// SPDX-License-Identifier: Apache-2.0
// Transport-wide congestion control (draft-holmer-rmcat-transport-wide-cc-extensions-01).
//
// Two halves, one per direction:
// - twcc_rx: as a receiver of a publisher's media, record when each transport-wide sequence
//   number arrived and report it back, so the browser's own sender-side estimator (GoogCC)
//   can size its uplink.
// - twcc_tx: as a sender to a subscriber, number every packet, read the subscriber's arrival
//   reports, and run a delay-based estimator (inter-group delay trend, overuse detector with
//   an adaptive threshold, AIMD rate control) to find the downlink rate before loss sets in.
//   The same feedback gives exact network loss: packets we never sent are not in it.
#pragma once

#include "common.h"

#define TWCC_RX_WINDOW 2048  /* arrivals kept until reported; a power of two */
#define TWCC_TX_HISTORY 4096 /* sent packets kept for matching feedback; a power of two */
#define TWCC_TREND_WINDOW 20

/* ---------- receiving side ---------- */

typedef struct {
    bool init;
    uint16_t last_raw;
    int64_t last_unwrapped;
    int64_t max_seq;     /* highest unwrapped sequence number seen */
    int64_t next_report; /* first sequence number the next feedback covers */
    int64_t seq_at[TWCC_RX_WINDOW];
    int64_t arrival_us[TWCC_RX_WINDOW];
    uint8_t fb_count;
} twcc_rx_t;

void twcc_rx_on_packet(twcc_rx_t *t, uint16_t seq, int64_t now_us);
/* Builds one feedback packet for everything since the last one. Returns its length, or 0 when
 * there is nothing new to report. */
size_t twcc_rx_build_feedback(twcc_rx_t *t, uint8_t *out, size_t cap, uint32_t sender_ssrc,
                              uint32_t media_ssrc);

/* ---------- parsing feedback ---------- */

typedef struct {
    uint16_t seq;
    bool received;
    int64_t arrival_us; /* receiver clock; meaningful only relative to other arrivals */
} twcc_result_t;

/* Decodes a transport-cc feedback packet (the whole RTCP packet, header included) into up to
 * `max` results. Returns how many, or -1 if malformed. */
int twcc_parse_feedback(const uint8_t *pkt, size_t len, twcc_result_t *out, int max);

/* ---------- sending side ---------- */

typedef struct {
    uint16_t seq;
    uint16_t size;
    bool used;
    int64_t send_us;
} twcc_sent_t;

typedef enum { TWCC_NORMAL, TWCC_OVERUSE, TWCC_UNDERUSE } twcc_usage_t;

typedef struct {
    uint16_t next_seq;
    twcc_sent_t sent[TWCC_TX_HISTORY];

    /* Packet groups: packets sent within 5 ms of each other count as one. */
    bool have_group, have_prev;
    int64_t group_first_send, group_send, group_arrival;
    int64_t prev_send, prev_arrival;

    /* Trendline filter over the accumulated delay variation. */
    double accumulated_ms;
    double smoothed_ms;
    int64_t first_arrival_us;
    double trend_x[TWCC_TREND_WINDOW], trend_y[TWCC_TREND_WINDOW];
    int trend_n, trend_head;
    int num_deltas;
    double prev_trend;
    /* Queueing delay is the smoothed delay above its recent floor; jitter is how far single
     * groups stray from the smoothed delay. Overuse needs a queue that stands out from jitter. */
    double base_ms;
    double jitter_ms;
    int64_t prev_group_arrival_us;

    /* Overuse detector. */
    double threshold;
    double time_over_ms;
    int overuse_count;
    int64_t last_detect_us;
    twcc_usage_t usage;

    /* Rate control. */
    double estimate_bps;
    int64_t last_update_us;
    int64_t last_decrease_us;
    /* Received bytes over a sliding window, by arrival time, for the acked bitrate. */
    int64_t acked_window_start_us;
    double acked_bytes;
    double acked_bps;

    uint64_t feedback_count;
    int64_t last_feedback_us;
    /* The estimate only limits sending for a while after an overuse: an SFU forwards at the
     * media rate, so a standing cap near it would starve keyframe bursts. */
    int64_t limit_until_us;
    /* Packets reported received and lost since the caller last took them. */
    uint32_t loss_received;
    uint32_t loss_lost;
} twcc_tx_t;

void twcc_tx_init(twcc_tx_t *t, double start_bps);
/* Numbers a packet about to go out and remembers when. Returns the sequence number to write. */
uint16_t twcc_tx_on_send(twcc_tx_t *t, size_t size, int64_t now_us);
/* Feeds a subscriber's feedback packet into the estimator. */
void twcc_tx_on_feedback(twcc_tx_t *t, const uint8_t *pkt, size_t len, int64_t now_us,
                         double min_bps, double max_bps);
/* The delay-based limit, or 0 when the path has shown no recent queuing. */
double twcc_tx_limit_bps(const twcc_tx_t *t, int64_t now_us);
