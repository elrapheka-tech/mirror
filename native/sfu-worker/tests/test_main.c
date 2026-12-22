// SPDX-License-Identifier: Apache-2.0
// Unit tests for the pure parsing/building code in the worker.
#include "codec.h"
#include "json.h"
#include "pacer.h"
#include "room.h"
#include "recorder.h"
#include "rtp.h"
#include "stun.h"
#include "twcc.h"

#include <arpa/inet.h>
#include <unistd.h>
#include <netinet/in.h>

static int g_failures;

#define CHECK(cond)                                                                                \
    do {                                                                                           \
        if (!(cond)) {                                                                             \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);                        \
            g_failures++;                                                                          \
        }                                                                                          \
    } while (0)

static void test_json(void) {
    const char *s = "{\"id\":7,\"method\":\"createRoom\",\"params\":{\"roomId\":\"a\\u00e9\","
                    "\"record\":true,\"ssrcs\":[1,2,3]}}";
    json_t *j = json_parse(s, strlen(s));
    CHECK(j != NULL);
    CHECK(json_get_num(j, "id", 0) == 7);
    CHECK(strcmp(json_get_str(j, "method", ""), "createRoom") == 0);
    json_t *params = json_get(j, "params");
    CHECK(strcmp(json_get_str(params, "roomId", ""), "a\xc3\xa9") == 0);
    CHECK(json_get_bool(params, "record", false));
    json_t *arr = json_get(params, "ssrcs");
    CHECK(arr && arr->len == 3 && json_at(arr, 2)->num == 3);
    json_free(j);
    CHECK(json_parse("{\"a\":", 5) == NULL);
    CHECK(json_parse("[1,2] x", 7) == NULL);

    sbuf_t sb;
    sb_init(&sb);
    sb_json_str(&sb, "q\"\n");
    CHECK(strcmp(sb.buf, "\"q\\\"\\n\"") == 0);
    sb_free(&sb);
}

static void test_stun_roundtrip(void) {
    /* Build a request the way a browser would: USERNAME, USE-CANDIDATE, MESSAGE-INTEGRITY. */
    uint8_t req[256] = {0};
    wr16(req, STUN_BINDING_REQUEST);
    wr32(req + 4, STUN_MAGIC);
    for (int i = 0; i < 12; i++) req[8 + i] = (uint8_t)i;
    size_t off = 20;
    const char *user = "srv1:cli1";
    wr16(req + off, 0x0006);
    wr16(req + off + 2, (uint16_t)strlen(user));
    memcpy(req + off + 4, user, strlen(user));
    off += 4 + ((strlen(user) + 3) & ~3u);
    wr16(req + off, 0x0025);
    wr16(req + off + 2, 0);
    off += 4;
    /* MESSAGE-INTEGRITY over everything before it, length covering the attribute. */
    struct sockaddr_in from;
    memset(&from, 0, sizeof(from));
    from.sin_family = AF_INET;
    from.sin_port = htons(54321);
    inet_pton(AF_INET, "192.0.2.10", &from.sin_addr);
    uint8_t resp[128];
    size_t rlen = stun_build_binding_success(resp, req + 8, (struct sockaddr *)&from, "secretpw");
    CHECK(rlen == 20 + 12 + 24 + 8);
    CHECK(rd16(resp) == STUN_BINDING_SUCCESS);
    CHECK(rd16(resp + 2) == rlen - 20);
    /* XOR-MAPPED-ADDRESS decodes back to the sender. */
    CHECK((rd16(resp + 26) ^ (STUN_MAGIC >> 16)) == 54321);
    CHECK((rd32(resp + 28) ^ STUN_MAGIC) == ntohl(from.sin_addr.s_addr));
    /* FINGERPRINT matches CRC32 of the message before it. */
    uint32_t fp = rd32(resp + rlen - 4);
    CHECK(fp == (stun_crc32(resp, rlen - 8) ^ 0x5354554Eu));
    /* Our own response verifies with our integrity check. */
    stun_msg_t m;
    CHECK(stun_parse(resp, rlen, &m));
    CHECK(m.has_integrity);
    CHECK(stun_check_integrity(resp, rlen, &m, "secretpw"));
    CHECK(!stun_check_integrity(resp, rlen, &m, "wrong"));

    stun_msg_t q;
    wr16(req + 2, (uint16_t)(off - 20));
    CHECK(stun_parse(req, off, &q));
    CHECK(q.has_username && strcmp(q.username, user) == 0);
    CHECK(q.use_candidate);
}

static void test_crc32(void) {
    /* Standard check value for "123456789". */
    CHECK(stun_crc32((const uint8_t *)"123456789", 9) == 0xCBF43926u);
    /* Ogg CRC (poly 0x04C11DB7, no reflection, init 0) check value. */
    CHECK(ogg_crc32((const uint8_t *)"123456789", 9) == 0x89A1897Fu);
}

static void test_vp8(void) {
    /* X=1 S=1 PID=0; I=1 L=1 T=1; 15-bit picture id 0x1234; TL0PICIDX 9; TID=2 Y=1; then a
     * keyframe payload byte (P bit clear). */
    uint8_t p[] = {0x90, 0xE0, 0x80 | 0x12, 0x34, 0x09, (2 << 6) | 0x20, 0x10, 0xAA};
    vpx_desc_t d;
    CHECK(vp8_parse(p, sizeof(p), &d));
    CHECK(d.start_of_frame && d.keyframe);
    CHECK(d.has_picture_id && d.picture_id_15bit && d.picture_id == 0x1234);
    CHECK(d.has_tl0picidx && d.tl0picidx == 9);
    CHECK(d.tid == 2);
    CHECK(d.header_len == 6);
    vpx_write_picture_id(p, &d, 0x0042);
    vpx_write_tl0picidx(p, &d, 77);
    vpx_desc_t e;
    CHECK(vp8_parse(p, sizeof(p), &e));
    CHECK(e.picture_id == 0x0042 && e.tl0picidx == 77);
    p[6] = 0x11; /* inter frame */
    CHECK(vp8_parse(p, sizeof(p), &e) && !e.keyframe);
}

static void test_vp9(void) {
    /* I=1 P=0 L=1 F=0 B=1 E=1; picture id 15-bit 0x0101; TID=1 SID=0; TL0PICIDX 4. */
    uint8_t p[] = {0x80 | 0x20 | 0x08 | 0x04, 0x81, 0x01, (1 << 5), 0x04, 0x55};
    vpx_desc_t d;
    CHECK(vp9_parse(p, sizeof(p), &d));
    CHECK(d.keyframe && d.start_of_frame && d.end_of_frame);
    CHECK(d.picture_id == 0x0101 && d.tid == 1 && d.tl0picidx == 4);
    CHECK(d.header_len == 5);
    /* Flexible mode inter frame with two P_DIFF bytes. */
    uint8_t f[] = {0x80 | 0x40 | 0x20 | 0x10 | 0x08, 0x05, (2 << 5), 0x03, 0x02, 0x99};
    CHECK(vp9_parse(f, sizeof(f), &d));
    CHECK(!d.keyframe && d.tid == 2 && !d.has_tl0picidx && d.header_len == 5);
}

static void test_rtp(void) {
    /* Header with one-byte extension: id 1 (audio level) = 0x85. */
    uint8_t p[] = {0x90, 0x6F, 0x00, 0x05, 0, 0, 0, 100, 0, 0, 0, 7,
                   0xBE, 0xDE, 0x00, 0x01, 0x10, 0x85, 0x00, 0x00, 0xF8, 0xFF};
    rtp_pkt_t pkt;
    CHECK(rtp_parse(p, sizeof(p), &pkt));
    CHECK(pkt.pt == 111 && pkt.seq == 5 && pkt.ts == 100 && pkt.ssrc == 7);
    CHECK(pkt.payload_len == 2 && pkt.payload[0] == 0xF8);
    const uint8_t *v;
    CHECK(rtp_find_ext(&pkt, 1, &v) == 1 && v[0] == 0x85);
    CHECK(rtp_find_ext(&pkt, 2, &v) < 0);
    CHECK(!rtp_is_rtcp(p, sizeof(p)));

    uint8_t b[128];
    uint16_t seqs[] = {100, 101, 103, 200};
    size_t n = rtcp_build_nack(b, 1, 2, seqs, 4);
    CHECK(n == 20);
    CHECK(rd16(b + 12) == 100 && rd16(b + 14) == 0x0005);
    CHECK(rd16(b + 16) == 200 && rd16(b + 18) == 0);
    CHECK(rtp_is_rtcp(b, n));
    uint32_t ssrc = 9;
    n = rtcp_build_remb(b, 1, 1000000, &ssrc, 1);
    uint8_t exp = b[17] >> 2;
    uint32_t mantissa = ((uint32_t)(b[17] & 3) << 16) | rd16(b + 18);
    CHECK(n == 24 && ((uint64_t)mantissa << exp) <= 1000000 &&
          ((uint64_t)mantissa << exp) > 990000);
}

static int g_sent;

static void count_send(void *user, uint8_t *data, size_t len) {
    (void)user;
    (void)data;
    (void)len;
    g_sent++;
}

/* A burst that fits in the 100 ms budget must leave the queue, and a REMB near the media rate
 * must not cap an uncongested subscriber. */
static void test_pacer(void) {
    pacer_t p;
    pacer_init(&p, g_cfg.start_bps);
    uint8_t pkt[200];
    memset(pkt, 0, sizeof(pkt));
    for (int i = 0; i < 8; i++) CHECK(pacer_enqueue(&p, PRIO_BASE, pkt, sizeof(pkt), 1000));
    g_sent = 0;
    pacer_drain(&p, 1000, count_send, NULL);
    CHECK(g_sent == 8);
    CHECK(p.drops_total == 0);

    CHECK(pacer_enqueue(&p, PRIO_BASE, pkt, sizeof(pkt), 1000));
    pacer_drain(&p, 1000 + g_cfg.queue_ms + 40, count_send, NULL);
    CHECK(p.drops_expired == 1);
    CHECK(g_sent == 8);

    pacer_on_remb(&p, 300000, 5000);
    CHECK(pacer_limit_bps(&p, 5000) == g_cfg.start_bps);
    /* 5% reported lost while this pacer sent everything itself: that is network loss. */
    p.sent_since_loss = 100;
    p.dropped_since_loss = 0;
    pacer_on_loss(&p, 0.05, 5000);
    CHECK(pacer_limit_bps(&p, 5000) == 300000);
    CHECK(pacer_limit_bps(&p, 5000 + 3000) == p.estimate_bps); /* REMB went stale */
    /* Loss the pacer caused itself (it dropped 1 in 10) is not the network's. */
    pacer_t q;
    pacer_init(&q, g_cfg.start_bps);
    q.sent_since_loss = 90;
    q.dropped_since_loss = 10;
    pacer_on_loss(&q, 0.10, 5000);
    CHECK(!q.loss_limited && q.estimate_bps >= g_cfg.start_bps);
    pacer_free(&q);
    pacer_free(&p);
}

/* On a link too slow even for the voices, audio still goes out, all of it and on time, and
 * video waits; the debt this runs up is bounded, so video resumes once the link allows. */
static void test_pacer_voice(void) {
    pacer_t p;
    pacer_init(&p, g_cfg.min_bps);
    p.estimate_bps = 20000; /* a third of one voice */
    uint8_t voice[160], video[1200];
    memset(voice, 0, sizeof(voice));
    memset(video, 0, sizeof(video));
    g_sent = 0;
    uint64_t t = 1000;
    for (int i = 0; i < 200; i++, t += 20) { /* 4 s of 20 ms Opus packets */
        CHECK(pacer_enqueue(&p, PRIO_AUDIO, voice, sizeof(voice), t));
        pacer_enqueue(&p, PRIO_BASE, video, sizeof(video), t);
        pacer_drain(&p, t, count_send, NULL);
    }
    CHECK(p.q[PRIO_AUDIO].count == 0);
    CHECK(g_sent >= 200);       /* every voice packet left the moment it was drained */
    CHECK(g_sent < 200 + 40);   /* video got roughly what the rate leaves, not more */
    CHECK(p.credit_bytes >= -3000);
    pacer_free(&p);
}

/* Feedback round trip: arrivals in, statuses and arrival spacing back out, across a sequence
 * wrap and a lost packet. */
static void test_twcc_feedback(void) {
    static twcc_rx_t rx;
    memset(&rx, 0, sizeof(rx));
    int64_t t0 = 5000000;
    for (int i = 0; i < 10; i++) {
        uint16_t seq = (uint16_t)(65530 + i); /* wraps after 65535 */
        if (i == 4) continue;                 /* lost */
        int64_t gap = i == 7 ? 100000 : 3000; /* one large (2-byte) delta */
        t0 += gap;
        twcc_rx_on_packet(&rx, seq, t0);
    }
    uint8_t fb[1500];
    size_t n = twcc_rx_build_feedback(&rx, fb, sizeof(fb), 1, 2);
    CHECK(n > 20 && n % 4 == 0);
    CHECK(rtp_is_rtcp(fb, n) && (fb[0] & 0x1F) == 15 && fb[1] == RTCP_RTPFB);
    twcc_result_t r[64];
    int count = twcc_parse_feedback(fb, n, r, 64);
    CHECK(count == 10);
    CHECK(r[0].seq == 65530 && r[9].seq == 3);
    CHECK(!r[4].received && r[3].received && r[5].received);
    /* Spacing survives to the 250 us quantum: 3 ms, then the 100 ms gap before packet 7. */
    CHECK(llabs((r[1].arrival_us - r[0].arrival_us) - 3000) <= 250);
    CHECK(llabs((r[7].arrival_us - r[6].arrival_us) - 100000) <= 250);
    /* Everything was reported; nothing new until more arrives. */
    CHECK(twcc_rx_build_feedback(&rx, fb, sizeof(fb), 1, 2) == 0);
    fb[14] = 0xFF; /* claims more statuses than the packet holds */
    CHECK(twcc_parse_feedback(fb, n, r, 64) < 0);
}

/* Steady delay lets the estimate grow; a queue that keeps building trips overuse and puts a
 * limit below the rate that was flowing. */
static void test_twcc_estimator(void) {
    static twcc_tx_t tx;
    static twcc_rx_t rx;
    twcc_tx_init(&tx, 1000000);
    memset(&rx, 0, sizeof(rx));
    int64_t now = 1000000, queue = 0;
    uint8_t fb[1500];
    double steady = 0;
    for (int ms = 0; ms < 6000; ms += 10) {
        /* 1 Mbps: one 1250-byte packet every 10 ms. After 3 s each packet waits 2 ms longer. */
        if (ms >= 3000) queue += 2000;
        uint16_t seq = twcc_tx_on_send(&tx, 1250, now);
        twcc_rx_on_packet(&rx, seq, now + 20000 + queue);
        now += 10000;
        if (ms % 100 == 90) {
            size_t n = twcc_rx_build_feedback(&rx, fb, sizeof(fb), 1, 2);
            if (n) twcc_tx_on_feedback(&tx, fb, n, now + 20000 + queue, 150000, 8000000);
        }
        if (ms == 2990) {
            steady = tx.estimate_bps;
            CHECK(tx.usage != TWCC_OVERUSE);
            CHECK(twcc_tx_limit_bps(&tx, now) == 0); /* no queuing seen: no limit */
        }
    }
    CHECK(steady > 0);
    CHECK(tx.feedback_count > 50);
    CHECK(tx.last_decrease_us > 0);
    double limit = twcc_tx_limit_bps(&tx, now);
    CHECK(limit > 0 && limit < 1000000);
}

/* Jitter is not congestion: packets delayed by a random 0-40 ms each (in order, as on Wi-Fi or a
 * mobile link) at a steady 1 Mbps never trip overuse or limit the rate. */
static void test_twcc_jitter(void) {
    static twcc_tx_t tx;
    static twcc_rx_t rx;
    twcc_tx_init(&tx, 1000000);
    memset(&rx, 0, sizeof(rx));
    int64_t now = 1000000, last_arrival = 0;
    uint32_t lcg = 12345;
    uint8_t fb[1500];
    for (int ms = 0; ms < 10000; ms += 10) {
        lcg = lcg * 1103515245u + 12345u;
        int64_t arrival = now + 20000 + (int64_t)((lcg >> 16) % 40000);
        if (arrival < last_arrival) arrival = last_arrival;
        last_arrival = arrival;
        uint16_t seq = twcc_tx_on_send(&tx, 1250, now);
        twcc_rx_on_packet(&rx, seq, arrival);
        now += 10000;
        if (ms % 100 == 90) {
            size_t n = twcc_rx_build_feedback(&rx, fb, sizeof(fb), 1, 2);
            if (n) twcc_tx_on_feedback(&tx, fb, n, now + 60000, 150000, 8000000);
        }
    }
    CHECK(tx.feedback_count > 90);
    CHECK(tx.last_decrease_us == 0);
    CHECK(twcc_tx_limit_bps(&tx, now) == 0);
}

/* Two spatial layers in one temporal unit come out of the recorder as one IVF frame with a VP9
 * superframe index, so decoders see both layers instead of only the smallest. */
static void test_ivf_superframe(void) {
    char path[] = "/tmp/mirror-ivf-test-XXXXXX";
    int fd = mkstemp(path);
    CHECK(fd >= 0);
    close(fd);
    ivf_writer_t *w = ivf_open(path, true);
    CHECK(w != NULL);
    /* VP9 descriptor: I=1 (7-bit picture id), L=1, B/E per layer; keyframe (P=0). */
    uint8_t base[] = {0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x09,
                      0xAC, 0x05, 0x00, 0x00, 0x82, 0x22, 0x33};
    uint8_t upper[] = {0x80, 0x80, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x09,
                       0xAC, 0x05, 0x02, 0x00, 0x44, 0x55};
    rtp_pkt_t pkt;
    vpx_desc_t d;
    CHECK(rtp_parse(base, sizeof(base), &pkt) && vp9_parse(pkt.payload, pkt.payload_len, &d));
    CHECK(d.sid == 0 && d.keyframe && d.end_of_frame);
    ivf_push(w, &pkt, &d);
    CHECK(rtp_parse(upper, sizeof(upper), &pkt) && vp9_parse(pkt.payload, pkt.payload_len, &d));
    CHECK(d.sid == 1 && d.start_of_frame && pkt.marker);
    ivf_push(w, &pkt, &d);
    CHECK(ivf_frame_count(w) == 1);
    ivf_close(w);

    FILE *f = fopen(path, "rb");
    uint8_t buf[128];
    size_t n = f ? fread(buf, 1, sizeof(buf), f) : 0;
    if (f) fclose(f);
    unlink(path);
    /* 32-byte file header, 12-byte frame header, 3 + 2 payload bytes, 10-byte index. */
    CHECK(n == 32 + 12 + 5 + 10);
    uint32_t size = (uint32_t)buf[32] | (uint32_t)buf[33] << 8;
    CHECK(size == 15);
    const uint8_t *idx = buf + 44 + 5;
    uint8_t marker = 0xC0 | (3 << 3) | 1;
    CHECK(idx[0] == marker && idx[9] == marker);
    CHECK(idx[1] == 3 && idx[5] == 2); /* layer sizes, little-endian */
    CHECK(buf[44] == 0x82 && buf[47] == 0x44); /* layer frames copied unchanged */
}

int main(void) {
    test_json();
    test_ivf_superframe();
    test_twcc_feedback();
    test_twcc_estimator();
    test_twcc_jitter();
    test_stun_roundtrip();
    test_crc32();
    test_vp8();
    test_vp9();
    test_rtp();
    test_pacer();
    test_pacer_voice();
    if (g_failures) {
        fprintf(stderr, "%d check(s) failed\n", g_failures);
        return 1;
    }
    printf("all sfu-worker tests passed\n");
    return 0;
}
