// SPDX-License-Identifier: Apache-2.0
// Transport-wide congestion control (draft-holmer-rmcat-transport-wide-cc-extensions-01):
// send-side estimate from incoming feedback, and receive-side feedback generation.
#pragma once

#include "common.h"

#define TWCC_SEND_HIST 4096
#define TWCC_RX_WIN 1024
#define TWCC_MAX_STATUS 512

typedef enum {
    TWCC_NORMAL = 0,
    TWCC_UNDERUSE = 1,
    TWCC_OVERUSE = 2
} twcc_usage_t;

typedef struct {
    uint16_t seq;
    bool received;
    int64_t arrival_us;
} twcc_result_t;

typedef struct {
    uint16_t seq;
    int64_t arrival_us;
    uint8_t valid;
} twcc_rx_entry_t;

typedef struct {
    bool started;
    bool have_pending;
    uint16_t next_report;
    uint16_t max_seq;
    uint8_t fb_count;
    twcc_rx_entry_t ring[TWCC_RX_WIN];
} twcc_rx_t;

typedef struct {
    uint16_t seq;
    uint16_t size;
    uint8_t state; /* 0 empty, 1 sent/awaiting report, 2 reported */
    int64_t send_us;
} twcc_send_entry_t;

typedef struct {
    twcc_send_entry_t hist[TWCC_SEND_HIST];
    uint16_t next_seq;
    double estimate_bps;
    double measured_bps;
    double delay_trend_us;
    double prev_rel_us;
    bool have_prev_rel;
    int64_t last_feedback_us;
    int64_t last_decrease_us;
    int64_t limit_until_us;
    uint64_t feedback_count;
    uint64_t acked_packets;
    uint64_t lost_packets;
    twcc_usage_t usage;
} twcc_tx_t;

void twcc_tx_init(twcc_tx_t *tx, double start_bps);
/* Assigns and records the transport-wide sequence number of a packet about to be sent. */
uint16_t twcc_tx_on_send(twcc_tx_t *tx, size_t packet_size, int64_t now_us);
/* Parses one RTCP transport-cc feedback packet and updates the GCC estimate. */
void twcc_tx_on_feedback(twcc_tx_t *tx, const uint8_t *packet, size_t len, int64_t now_us,
                         double min_bps, double max_bps);
/* Current send limit in bps, or 0 when no overuse limit is active. */
double twcc_tx_limit_bps(const twcc_tx_t *tx, int64_t now_us);

void twcc_rx_on_packet(twcc_rx_t *rx, uint16_t seq, int64_t arrival_us);
/* Builds one RTCP RTPFB fmt=15 feedback packet for unreported received sequence numbers.
 * Returns its length, or 0 when nothing is pending. */
size_t twcc_rx_build_feedback(twcc_rx_t *rx, uint8_t *out, size_t cap, uint32_t sender_ssrc,
                              uint32_t media_ssrc);
/* Parses an RTCP transport-cc packet (including the RTCP header). Returns status count,
 * or -1 when the packet is malformed. */
int twcc_parse_feedback(const uint8_t *packet, size_t len, twcc_result_t *out, int max);
