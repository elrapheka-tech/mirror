// SPDX-License-Identifier: Apache-2.0
#include "twcc.h"

#define TWCC_TICK_US 250
#define TWCC_REF_TICKS 256 /* 64 ms / 250 us */
#define TWCC_MAX_FEEDBACK_STATUS 256
/* Queue-growth threshold per feedback interval (microseconds). */
#define TWCC_OVERUSE_THRESHOLD_US 4000.0
#define TWCC_OVERUSE_COOLDOWN_US 100000
#define TWCC_LIMIT_HOLD_US 2000000

/* ---------- sender side: GCC estimate from feedback ---------- */

static double clamp_bps(double bps, double min_bps, double max_bps) {
    if (bps < min_bps) return min_bps;
    if (bps > max_bps) return max_bps;
    return bps;
}

void twcc_tx_init(twcc_tx_t *tx, double start_bps) {
    memset(tx, 0, sizeof(*tx));
    tx->next_seq = 1;
    tx->estimate_bps = start_bps;
    tx->measured_bps = start_bps;
    tx->usage = TWCC_NORMAL;
}

uint16_t twcc_tx_on_send(twcc_tx_t *tx, size_t packet_size, int64_t now_us) {
    if (tx->next_seq == 0) tx->next_seq = 1;
    uint16_t seq = tx->next_seq++;
    twcc_send_entry_t *e = &tx->hist[seq & (TWCC_SEND_HIST - 1)];
    e->seq = seq;
    e->size = (uint16_t)(packet_size > 65535 ? 65535 : packet_size);
    e->state = 1;
    e->send_us = now_us;
    return seq;
}

void twcc_tx_on_feedback(twcc_tx_t *tx, const uint8_t *packet, size_t len, int64_t now_us,
                         double min_bps, double max_bps) {
    twcc_result_t results[TWCC_MAX_STATUS];
    int n = twcc_parse_feedback(packet, len, results, TWCC_MAX_STATUS);
    if (n <= 0) return;
    tx->feedback_count++;

    double sum_rel = 0;
    int n_rel = 0, recv = 0, lost = 0;
    uint64_t acked_bytes = 0;
    for (int i = 0; i < n; i++) {
        twcc_send_entry_t *e = &tx->hist[results[i].seq & (TWCC_SEND_HIST - 1)];
        if (e->state != 1 || e->seq != results[i].seq) continue;
        e->state = 2;
        if (results[i].received) {
            recv++;
            tx->acked_packets++;
            acked_bytes += e->size;
            sum_rel += (double)results[i].arrival_us - (double)e->send_us;
            n_rel++;
        } else {
            lost++;
            tx->lost_packets++;
        }
    }
    if (recv == 0 && lost == 0) return;
    int64_t dt_us = tx->last_feedback_us ? now_us - tx->last_feedback_us : 100000;
    if (dt_us < 10000) dt_us = 10000;
    if (dt_us > 1000000) dt_us = 1000000;
    tx->last_feedback_us = now_us;

    if (acked_bytes && dt_us > 0) {
        double bps = (double)acked_bytes * 8.0 * 1000000.0 / (double)dt_us;
        tx->measured_bps = tx->measured_bps > 0 ? 0.7 * tx->measured_bps + 0.3 * bps : bps;
    }

    double loss = (recv + lost) > 0 ? (double)lost / (double)(recv + lost) : 0.0;
    tx->usage = TWCC_NORMAL;

    bool decrease = false;
    if (loss > 0.10) decrease = true;
    if (n_rel > 0) {
        double mean_rel = sum_rel / (double)n_rel;
        if (tx->have_prev_rel) {
            double delta = mean_rel - tx->prev_rel_us;
            double scaled = delta * 100000.0 / (double)dt_us;
            tx->delay_trend_us = 0.6 * tx->delay_trend_us + 0.4 * scaled;
            if (tx->delay_trend_us > TWCC_OVERUSE_THRESHOLD_US ||
                scaled > TWCC_OVERUSE_THRESHOLD_US * 2.0) {
                tx->usage = TWCC_OVERUSE;
                decrease = true;
            } else if (scaled < -TWCC_OVERUSE_THRESHOLD_US) {
                tx->usage = TWCC_UNDERUSE;
            }
        }
        tx->prev_rel_us = mean_rel;
        tx->have_prev_rel = true;
    }

    if (decrease) {
        if (now_us - tx->last_decrease_us >= TWCC_OVERUSE_COOLDOWN_US) {
            double factor = tx->usage == TWCC_OVERUSE ? 0.85 : 1.0 - 0.5 * loss;
            if (factor < 0.5) factor = 0.5;
            tx->estimate_bps *= factor;
            if (tx->usage == TWCC_OVERUSE) tx->estimate_bps = tx->estimate_bps * 0.95;
            tx->estimate_bps = clamp_bps(tx->estimate_bps, min_bps, max_bps);
            tx->last_decrease_us = now_us;
            tx->limit_until_us = now_us + TWCC_LIMIT_HOLD_US;
            if (tx->usage == TWCC_OVERUSE) tx->delay_trend_us *= 0.5;
        }
    } else {
        double add = tx->estimate_bps * 0.05 * (double)dt_us / 100000.0;
        if (add < 1500.0) add = 1500.0;
        tx->estimate_bps = clamp_bps(tx->estimate_bps + add, min_bps, max_bps);
    }
}

double twcc_tx_limit_bps(const twcc_tx_t *tx, int64_t now_us) {
    if (tx->limit_until_us <= 0 || now_us >= tx->limit_until_us) return 0.0;
    return tx->estimate_bps;
}

/* ---------- receiver side: build feedback from received transport seqs ---------- */

void twcc_rx_on_packet(twcc_rx_t *rx, uint16_t seq, int64_t arrival_us) {
    if (!rx->started) {
        rx->started = true;
        rx->next_report = seq;
        rx->max_seq = seq;
        rx->have_pending = true;
    } else if (seq_newer(seq, rx->max_seq)) {
        rx->max_seq = seq;
    }
    /* Late arrivals for already-reported sequence numbers are ignored. */
    if ((int16_t)(seq - rx->next_report) < 0) return;
    twcc_rx_entry_t *e = &rx->ring[seq & (TWCC_RX_WIN - 1)];
    e->seq = seq;
    e->arrival_us = arrival_us;
    e->valid = 1;
    rx->have_pending = true;
}

static void put_chunk(uint16_t *chunks, int *n, uint16_t chunk) {
    if (*n < TWCC_MAX_STATUS) chunks[(*n)++] = chunk;
}

size_t twcc_rx_build_feedback(twcc_rx_t *rx, uint8_t *out, size_t cap, uint32_t sender_ssrc,
                              uint32_t media_ssrc) {
    if (!rx->started || !rx->have_pending) return 0;
    int16_t ahead = (int16_t)(rx->max_seq - rx->next_report);
    if (ahead < 0) {
        rx->have_pending = false;
        return 0;
    }
    int count = (int)ahead + 1;
    if (count > TWCC_MAX_FEEDBACK_STATUS) count = TWCC_MAX_FEEDBACK_STATUS;
    uint16_t base = rx->next_report;
    uint16_t end = (uint16_t)(base + count - 1);

    uint8_t sym[TWCC_MAX_FEEDBACK_STATUS];
    int32_t delta[TWCC_MAX_FEEDBACK_STATUS];
    uint8_t delta_bytes[TWCC_MAX_FEEDBACK_STATUS];
    bool have_recv = false;
    int64_t prev_ticks = 0;
    uint32_t ref64 = 0;

    for (int i = 0; i < count; i++) {
        uint16_t seq = (uint16_t)(base + i);
        twcc_rx_entry_t *e = &rx->ring[seq & (TWCC_RX_WIN - 1)];
        if (!e->valid || e->seq != seq) {
            sym[i] = 0;
            delta[i] = 0;
            delta_bytes[i] = 0;
            continue;
        }
        int64_t ticks = (e->arrival_us + TWCC_TICK_US / 2) / TWCC_TICK_US;
        if (!have_recv) {
            int64_t ref = ticks / TWCC_REF_TICKS;
            ref64 = (uint32_t)(ref & 0xFFFFFF);
            int64_t d = ticks - ref * TWCC_REF_TICKS;
            sym[i] = 1;
            delta[i] = (int32_t)d;
            delta_bytes[i] = 1;
            prev_ticks = ticks;
            have_recv = true;
        } else {
            int64_t d = ticks - prev_ticks;
            if (d >= 0 && d <= 255) {
                sym[i] = 1;
                delta[i] = (int32_t)d;
                delta_bytes[i] = 1;
            } else {
                if (d > 32767) d = 32767;
                if (d < -32768) d = -32768;
                sym[i] = 2;
                delta[i] = (int32_t)d;
                delta_bytes[i] = 2;
            }
            prev_ticks = ticks;
        }
        e->valid = 0;
    }
    if (!have_recv) {
        /* No packet in this range arrived: report all missing and advance. */
        for (int i = 0; i < count; i++) {
            sym[i] = 0;
            delta[i] = 0;
            delta_bytes[i] = 0;
        }
    }

    uint16_t chunks[TWCC_MAX_STATUS];
    int nchunks = 0;
    int pos = 0;
    while (pos < count) {
        uint8_t s = sym[pos];
        int run = 1;
        while (pos + run < count && sym[pos + run] == s && run < 8191) run++;
        if (run >= 2) {
            put_chunk(chunks, &nchunks, (uint16_t)(((uint16_t)(s & 3) << 13) | (uint16_t)run));
            pos += run;
        } else {
            uint16_t chunk = 0x8000 | 0x4000; /* T=1, S=1: 7 two-bit symbols */
            int take = count - pos < 7 ? count - pos : 7;
            for (int j = 0; j < 7; j++) {
                uint8_t v = j < take ? (uint8_t)(sym[pos + j] & 3) : 0;
                chunk |= (uint16_t)((uint16_t)v << (12 - 2 * j));
            }
            put_chunk(chunks, &nchunks, chunk);
            pos += take;
        }
    }
    size_t header = 20;
    size_t delta_len = 0;
    for (int i = 0; i < count; i++)
        if (sym[i]) delta_len += delta_bytes[i];
    size_t total = header + (size_t)nchunks * 2 + delta_len;
    size_t padded = (total + 3) & ~(size_t)3;
    if (padded > cap) return 0;

    memset(out, 0, padded);
    out[0] = (uint8_t)(0x80 | 15); /* RTPFB, FMT 15 */
    out[1] = 205;
    wr16(out + 2, (uint16_t)(padded / 4 - 1));
    wr32(out + 4, sender_ssrc);
    wr32(out + 8, media_ssrc);
    wr16(out + 12, base);
    wr16(out + 14, (uint16_t)count);
    out[16] = (uint8_t)((ref64 >> 16) & 0xFF);
    out[17] = (uint8_t)((ref64 >> 8) & 0xFF);
    out[18] = (uint8_t)(ref64 & 0xFF);
    out[19] = rx->fb_count++;
    size_t p = header;
    for (int i = 0; i < nchunks; i++) {
        wr16(out + p, chunks[i]);
        p += 2;
    }
    for (int i = 0; i < count; i++) {
        if (!sym[i]) continue;
        if (sym[i] == 1) {
            out[p++] = (uint8_t)delta[i];
        } else {
            wr16(out + p, (uint16_t)(int16_t)delta[i]);
            p += 2;
        }
    }
    rx->next_report = (uint16_t)(end + 1);
    rx->have_pending = (int16_t)(rx->max_seq - rx->next_report) >= 0;
    return padded;
}

int twcc_parse_feedback(const uint8_t *packet, size_t len, twcc_result_t *out, int max) {
    if (len < 20) return -1;
    if ((packet[0] & 0xC0) != 0x80 || (packet[0] & 0x1F) != 15 || packet[1] != 205) return -1;
    uint16_t base = rd16(packet + 12);
    uint16_t count = rd16(packet + 14);
    if (count == 0 || count > TWCC_MAX_STATUS) return -1;
    int32_t ref24 = ((int32_t)(((uint32_t)packet[16] << 16) | ((uint32_t)packet[17] << 8) |
                                packet[18])
                     << 8) >>
                    8;
    int64_t ref_ticks = (int64_t)ref24 * TWCC_REF_TICKS;
    uint8_t sym[TWCC_MAX_STATUS];
    int n = 0;
    size_t p = 20;
    while (n < count) {
        if (p + 2 > len) return -1;
        uint16_t chunk = rd16(packet + p);
        p += 2;
        if ((chunk & 0x8000) == 0) {
            uint8_t s = (uint8_t)((chunk >> 13) & 3);
            int run = chunk & 0x1FFF;
            if (run == 0) return -1;
            while (run-- > 0 && n < count) sym[n++] = s;
        } else if ((chunk & 0x4000) == 0) {
            for (int i = 13; i >= 0 && n < count; i--)
                sym[n++] = (uint8_t)(((chunk >> i) & 1) ? 1 : 0);
        } else {
            for (int j = 0; j < 7 && n < count; j++)
                sym[n++] = (uint8_t)((chunk >> (12 - 2 * j)) & 3);
        }
    }
    int outn = 0;
    int64_t prev_ticks = 0;
    bool have = false;
    for (int i = 0; i < n; i++) {
        uint8_t s = sym[i];
        bool received = false;
        int64_t ticks = 0;
        if (s == 1 || s == 2) {
            int64_t d;
            if (s == 1) {
                if (p + 1 > len) return -1;
                d = packet[p++];
            } else {
                if (p + 2 > len) return -1;
                d = (int16_t)rd16(packet + p);
                p += 2;
            }
            ticks = have ? prev_ticks + d : ref_ticks + d;
            prev_ticks = ticks;
            have = true;
            received = true;
        }
        if (outn < max) {
            out[outn].seq = (uint16_t)(base + i);
            out[outn].received = received;
            out[outn].arrival_us = received ? ticks * TWCC_TICK_US : 0;
        }
        outn++;
    }
    return outn;
}
