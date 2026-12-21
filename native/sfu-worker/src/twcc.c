// SPDX-License-Identifier: Apache-2.0
#include "twcc.h"

#include "rtp.h"

#include <math.h>

#define RX_MASK (TWCC_RX_WINDOW - 1)
#define TX_MASK (TWCC_TX_HISTORY - 1)
#define MAX_STATUSES_PER_FEEDBACK 500
#define DELTA_US 250
#define REF_US 64000

#define GROUP_US 5000 /* packets sent this close together form one group */
#define SMOOTHING 0.9 /* trendline smoothing of the accumulated delay */
#define THRESHOLD_GAIN 4.0
#define K_UP 0.0087  /* adaptive threshold: grows slowly ... */
#define K_DOWN 0.039 /* ... and shrinks faster */
#define OVERUSE_TIME_MS 10.0
#define DECREASE_FACTOR 0.85
#define DECREASE_INTERVAL_US 200000
#define INCREASE_PER_S 0.08
#define LIMIT_HOLD_US 5000000 /* how long a detected overuse keeps the limit in force */
#define QUEUE_MIN_MS 50.0       /* a delay rise smaller than this is jitter, not a queue ... */
#define QUEUE_JITTER_GAIN 5.0   /* ... and so is one within 5x the path's measured jitter */
#define BASE_DRIFT_MS_PER_S 2.0 /* the delay floor creeps up, forgetting old routes and drift */
#define DECREASE_FLOOR 0.7      /* a decrease starts from at least this share of the estimate */
#define ACKED_WINDOW_US 500000

/* ---------- receiving side ---------- */

void twcc_rx_on_packet(twcc_rx_t *t, uint16_t seq, int64_t now_us) {
    int64_t v;
    if (!t->init) {
        t->init = true;
        /* Start one wrap up, so going back a little stays positive; the low 16 bits must stay
         * the packet's own sequence number, since feedback reports them. */
        v = 65536 + seq;
        t->max_seq = v;
        t->next_report = v;
    } else {
        v = t->last_unwrapped + (int16_t)(uint16_t)(seq - t->last_raw);
    }
    t->last_raw = seq;
    t->last_unwrapped = v;
    if (v < t->next_report) return; /* already reported as lost; too late to matter */
    if (v > t->max_seq) t->max_seq = v;
    if (t->max_seq - t->next_report >= TWCC_RX_WINDOW) t->next_report = t->max_seq - TWCC_RX_WINDOW + 1;
    t->seq_at[v & RX_MASK] = v;
    t->arrival_us[v & RX_MASK] = now_us;
}

size_t twcc_rx_build_feedback(twcc_rx_t *t, uint8_t *out, size_t cap, uint32_t sender_ssrc,
                              uint32_t media_ssrc) {
    if (!t->init || t->max_seq < t->next_report) return 0;
    int64_t base = t->next_report;
    int count = (int)(t->max_seq - base + 1);
    if (count > MAX_STATUSES_PER_FEEDBACK) count = MAX_STATUSES_PER_FEEDBACK;
    /* Header 20, chunks of 7 two-bit statuses, deltas of at most 2 bytes, padding. */
    size_t worst = 20 + (size_t)((count + 6) / 7) * 2 + (size_t)count * 2 + 3;
    if (worst > cap) return 0;

    int first = -1;
    for (int i = 0; i < count; i++) {
        int64_t v = base + i;
        if (t->seq_at[v & RX_MASK] == v) {
            first = i;
            break;
        }
    }
    if (first < 0) return 0;
    int64_t ref = t->arrival_us[(base + first) & RX_MASK] / REF_US;

    uint8_t status[MAX_STATUSES_PER_FEEDBACK];
    int16_t delta[MAX_STATUSES_PER_FEEDBACK];
    int64_t prev = ref * REF_US;
    for (int i = 0; i < count; i++) {
        int64_t v = base + i;
        if (t->seq_at[v & RX_MASK] != v) {
            status[i] = 0;
            continue;
        }
        int64_t d = t->arrival_us[v & RX_MASK] - prev;
        int64_t q = d >= 0 ? (d + DELTA_US / 2) / DELTA_US : -((-d + DELTA_US / 2) / DELTA_US);
        if (q > INT16_MAX) q = INT16_MAX;
        if (q < INT16_MIN) q = INT16_MIN;
        status[i] = (q >= 0 && q <= 255) ? 1 : 2;
        delta[i] = (int16_t)q;
        prev += q * DELTA_US; /* accumulate the quantized value so rounding never drifts */
    }

    size_t off = 20;
    for (int i = 0; i < count; i += 7) {
        uint16_t chunk = 0xC000; /* status vector, two-bit symbols */
        for (int j = 0; j < 7 && i + j < count; j++) chunk |= (uint16_t)(status[i + j] << (12 - 2 * j));
        wr16(out + off, chunk);
        off += 2;
    }
    for (int i = 0; i < count; i++) {
        if (status[i] == 1) out[off++] = (uint8_t)delta[i];
        else if (status[i] == 2) {
            wr16(out + off, (uint16_t)delta[i]);
            off += 2;
        }
    }
    while (off % 4) out[off++] = 0;

    out[0] = 0x80 | 15;
    out[1] = RTCP_RTPFB;
    wr16(out + 2, (uint16_t)(off / 4 - 1));
    wr32(out + 4, sender_ssrc);
    wr32(out + 8, media_ssrc);
    wr16(out + 12, (uint16_t)base);
    wr16(out + 14, (uint16_t)count);
    out[16] = (uint8_t)(ref >> 16);
    out[17] = (uint8_t)(ref >> 8);
    out[18] = (uint8_t)ref;
    out[19] = t->fb_count++;
    t->next_report = base + count;
    return off;
}

/* ---------- parsing feedback ---------- */

int twcc_parse_feedback(const uint8_t *pkt, size_t len, twcc_result_t *out, int max) {
    if (len < 20) return -1;
    size_t plen = ((size_t)rd16(pkt + 2) + 1) * 4;
    if (plen > len) return -1;
    uint16_t base = rd16(pkt + 12);
    int count = rd16(pkt + 14);
    int32_t ref = (int32_t)((uint32_t)pkt[16] << 16 | (uint32_t)pkt[17] << 8 | pkt[18]);
    if (ref & 0x800000) ref -= 0x1000000; /* 24-bit signed */
    if (count > max) return -1;

    uint8_t status[1024];
    if (count > (int)sizeof(status)) return -1;
    size_t off = 20;
    int n = 0;
    while (n < count) {
        if (off + 2 > plen) return -1;
        uint16_t chunk = rd16(pkt + off);
        off += 2;
        if (!(chunk & 0x8000)) {
            uint8_t sym = (uint8_t)((chunk >> 13) & 0x3);
            int run = chunk & 0x1FFF;
            for (int i = 0; i < run && n < count; i++) status[n++] = sym;
        } else if (!(chunk & 0x4000)) {
            for (int i = 0; i < 14 && n < count; i++) status[n++] = (uint8_t)((chunk >> (13 - i)) & 0x1);
        } else {
            for (int i = 0; i < 7 && n < count; i++) status[n++] = (uint8_t)((chunk >> (12 - 2 * i)) & 0x3);
        }
    }
    int64_t arrival = (int64_t)ref * REF_US;
    for (int i = 0; i < count; i++) {
        out[i].seq = (uint16_t)(base + i);
        out[i].received = status[i] == 1 || status[i] == 2;
        out[i].arrival_us = 0;
        if (status[i] == 1) {
            if (off + 1 > plen) return -1;
            arrival += (int64_t)pkt[off] * DELTA_US;
            off += 1;
        } else if (status[i] == 2) {
            if (off + 2 > plen) return -1;
            arrival += (int64_t)(int16_t)rd16(pkt + off) * DELTA_US;
            off += 2;
        }
        if (out[i].received) out[i].arrival_us = arrival;
    }
    return count;
}

/* ---------- sending side ---------- */

void twcc_tx_init(twcc_tx_t *t, double start_bps) {
    memset(t, 0, sizeof(*t));
    t->threshold = 12.5;
    t->time_over_ms = -1;
    t->estimate_bps = start_bps;
    t->usage = TWCC_NORMAL;
}

uint16_t twcc_tx_on_send(twcc_tx_t *t, size_t size, int64_t now_us) {
    uint16_t seq = t->next_seq++;
    twcc_sent_t *s = &t->sent[seq & TX_MASK];
    s->seq = seq;
    s->size = (uint16_t)(size > UINT16_MAX ? UINT16_MAX : size);
    s->send_us = now_us;
    s->used = true;
    return seq;
}

static void detect(twcc_tx_t *t, double trend, double send_delta_ms, int64_t now_us) {
    int n = t->num_deltas < 60 ? t->num_deltas : 60;
    double modified = n * trend * THRESHOLD_GAIN;
    /* A rising trend alone is often just jitter (Wi-Fi, mobile): the slope over a short window
     * swings wildly. Only a delay that actually stands above its floor is a queue. */
    double queue_ms = t->smoothed_ms - t->base_ms;
    bool queued = queue_ms > fmax(QUEUE_MIN_MS, QUEUE_JITTER_GAIN * t->jitter_ms);
    if (modified > t->threshold && !queued) {
        t->time_over_ms = -1;
        t->overuse_count = 0;
        t->usage = TWCC_NORMAL;
    } else if (modified > t->threshold) {
        t->time_over_ms = t->time_over_ms < 0 ? send_delta_ms / 2 : t->time_over_ms + send_delta_ms;
        t->overuse_count++;
        if (t->time_over_ms > OVERUSE_TIME_MS && t->overuse_count > 1 && trend >= t->prev_trend) {
            t->time_over_ms = 0;
            t->overuse_count = 0;
            t->usage = TWCC_OVERUSE;
        }
    } else if (modified < -t->threshold) {
        t->time_over_ms = -1;
        t->overuse_count = 0;
        t->usage = TWCC_UNDERUSE;
    } else {
        t->time_over_ms = -1;
        t->overuse_count = 0;
        t->usage = TWCC_NORMAL;
    }
    /* The threshold follows the trend, so steady jitter on a path stops counting as overuse,
     * but a large jump (likely a real queue) does not move it. */
    double abs_mod = fabs(modified);
    if (abs_mod <= t->threshold + 15.0) {
        double dt_ms = t->last_detect_us ? (double)(now_us - t->last_detect_us) / 1000.0 : 0;
        if (dt_ms > 100) dt_ms = 100;
        double k = abs_mod < t->threshold ? K_DOWN : K_UP;
        t->threshold += k * (abs_mod - t->threshold) * dt_ms;
        if (t->threshold < 6) t->threshold = 6;
        if (t->threshold > 600) t->threshold = 600;
    }
    t->last_detect_us = now_us;
}

static void on_group_delta(twcc_tx_t *t, double delay_var_ms, double send_delta_ms,
                           int64_t arrival_us, int64_t now_us) {
    if (t->num_deltas < 1000) t->num_deltas++;
    t->accumulated_ms += delay_var_ms;
    t->smoothed_ms = SMOOTHING * t->smoothed_ms + (1 - SMOOTHING) * t->accumulated_ms;
    t->jitter_ms = 0.95 * t->jitter_ms + 0.05 * fabs(t->accumulated_ms - t->smoothed_ms);
    double since_s =
        t->prev_group_arrival_us ? (double)(arrival_us - t->prev_group_arrival_us) / 1e6 : 0;
    if (since_s < 0 || since_s > 1) since_s = 0;
    t->prev_group_arrival_us = arrival_us;
    double floor_ms = t->base_ms + BASE_DRIFT_MS_PER_S * since_s;
    t->base_ms = t->num_deltas == 1 ? t->smoothed_ms : fmin(floor_ms, t->smoothed_ms);
    if (!t->first_arrival_us) t->first_arrival_us = arrival_us;
    int k = (t->trend_head + t->trend_n) % TWCC_TREND_WINDOW;
    if (t->trend_n == TWCC_TREND_WINDOW) {
        k = t->trend_head;
        t->trend_head = (t->trend_head + 1) % TWCC_TREND_WINDOW;
    } else {
        t->trend_n++;
    }
    t->trend_x[k] = (double)(arrival_us - t->first_arrival_us) / 1000.0;
    t->trend_y[k] = t->smoothed_ms;

    double trend = t->prev_trend;
    if (t->trend_n == TWCC_TREND_WINDOW) {
        /* Least-squares slope of smoothed delay over arrival time. */
        double mx = 0, my = 0;
        for (int i = 0; i < t->trend_n; i++) {
            mx += t->trend_x[i];
            my += t->trend_y[i];
        }
        mx /= t->trend_n;
        my /= t->trend_n;
        double num = 0, den = 0;
        for (int i = 0; i < t->trend_n; i++) {
            num += (t->trend_x[i] - mx) * (t->trend_y[i] - my);
            den += (t->trend_x[i] - mx) * (t->trend_x[i] - mx);
        }
        if (den > 0) trend = num / den;
    }
    detect(t, trend, send_delta_ms, now_us);
    t->prev_trend = trend;
}

static void on_received(twcc_tx_t *t, int64_t send_us, int64_t arrival_us, uint16_t size,
                        int64_t now_us) {
    if (!t->acked_window_start_us) t->acked_window_start_us = arrival_us;
    t->acked_bytes += size;
    int64_t span = arrival_us - t->acked_window_start_us;
    if (span >= ACKED_WINDOW_US) {
        t->acked_bps = t->acked_bytes * 8.0 * 1e6 / (double)span;
        t->acked_bytes = 0;
        t->acked_window_start_us = arrival_us;
    } else if (span < 0) {
        t->acked_window_start_us = arrival_us; /* receiver clock jumped */
        t->acked_bytes = size;
    }

    if (!t->have_group) {
        t->have_group = true;
        t->group_first_send = t->group_send = send_us;
        t->group_arrival = arrival_us;
        return;
    }
    if (send_us - t->group_first_send <= GROUP_US) {
        if (send_us > t->group_send) t->group_send = send_us;
        if (arrival_us > t->group_arrival) t->group_arrival = arrival_us;
        return;
    }
    if (send_us < t->group_first_send) return; /* reordered from an older group */
    if (t->have_prev) {
        double send_delta = (double)(t->group_send - t->prev_send) / 1000.0;
        double arrival_delta = (double)(t->group_arrival - t->prev_arrival) / 1000.0;
        on_group_delta(t, arrival_delta - send_delta, send_delta, t->group_arrival, now_us);
    }
    t->prev_send = t->group_send;
    t->prev_arrival = t->group_arrival;
    t->have_prev = true;
    t->group_first_send = t->group_send = send_us;
    t->group_arrival = arrival_us;
}

void twcc_tx_on_feedback(twcc_tx_t *t, const uint8_t *pkt, size_t len, int64_t now_us,
                         double min_bps, double max_bps) {
    twcc_result_t results[1024];
    int n = twcc_parse_feedback(pkt, len, results, 1024);
    if (n <= 0) return;
    t->feedback_count++;
    t->last_feedback_us = now_us;
    for (int i = 0; i < n; i++) {
        twcc_sent_t *s = &t->sent[results[i].seq & TX_MASK];
        if (!s->used || s->seq != results[i].seq) continue;
        /* Each sent packet counts once, so a repeated report cannot inflate loss or rate. */
        s->used = false;
        if (!results[i].received) {
            t->loss_lost++;
            continue;
        }
        t->loss_received++;
        on_received(t, s->send_us, results[i].arrival_us, s->size, now_us);
    }

    double dt_s = t->last_update_us ? (double)(now_us - t->last_update_us) / 1e6 : 0;
    if (dt_s > 1) dt_s = 1;
    t->last_update_us = now_us;
    switch (t->usage) {
    case TWCC_OVERUSE:
        if (now_us - t->last_decrease_us >= DECREASE_INTERVAL_US) {
            /* What got through is the right base on a full path; but a viewer whose tiles were
             * just stepped down or paused receives little, and cutting below that would spiral. */
            double base = fmax(t->acked_bps, DECREASE_FLOOR * t->estimate_bps);
            t->estimate_bps = DECREASE_FACTOR * base;
            t->last_decrease_us = now_us;
            t->limit_until_us = now_us + LIMIT_HOLD_US;
        }
        break;
    case TWCC_NORMAL:
        t->estimate_bps *= 1.0 + INCREASE_PER_S * dt_s;
        /* Do not grow far past what the path has actually carried. */
        if (t->acked_bps > 0 && t->estimate_bps > 1.5 * t->acked_bps + 100000)
            t->estimate_bps = 1.5 * t->acked_bps + 100000;
        break;
    case TWCC_UNDERUSE: break; /* queues are draining: hold until they settle */
    }
    if (t->estimate_bps < min_bps) t->estimate_bps = min_bps;
    if (t->estimate_bps > max_bps) t->estimate_bps = max_bps;
}

double twcc_tx_limit_bps(const twcc_tx_t *t, int64_t now_us) {
    return now_us < t->limit_until_us ? t->estimate_bps : 0;
}
