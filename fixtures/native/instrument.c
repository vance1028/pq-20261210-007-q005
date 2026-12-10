#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifndef PROFILE
#define PROFILE 1
#endif

static uint16_t u16le(const unsigned char *bytes) {
    return (uint16_t)bytes[0] | (uint16_t)((uint16_t)bytes[1] << 8);
}

static uint32_t u32le(const unsigned char *bytes) {
    return (uint32_t)bytes[0] | ((uint32_t)bytes[1] << 8) |
           ((uint32_t)bytes[2] << 16) | ((uint32_t)bytes[3] << 24);
}

static void le16(unsigned char *bytes, uint16_t value) {
    bytes[0] = (unsigned char)value;
    bytes[1] = (unsigned char)(value >> 8);
}

static void be16(unsigned char *bytes, uint16_t value) {
    bytes[0] = (unsigned char)(value >> 8);
    bytes[1] = (unsigned char)value;
}

static void le32(unsigned char *bytes, uint32_t value) {
    le16(bytes, (uint16_t)value);
    le16(bytes + 2, (uint16_t)(value >> 16));
}

static uint32_t fnv(const unsigned char *bytes, size_t length) {
    uint32_t hash = UINT32_C(2166136261);
    for (size_t at = 0; at < length; ++at) {
        hash = (hash ^ bytes[at]) * UINT32_C(16777619);
    }
    return hash;
}

static int32_t read_case(const unsigned char *bytes) {
    uint32_t word = u32le(bytes);
    return word <= INT32_MAX ? (int32_t)word : -1 - (int32_t)(UINT32_MAX - word);
}

static void encode(unsigned char *out, int32_t level, int32_t temp, int32_t cond) {
    out[4] = 0x13;
    out[5] = 0x29;
    out[10] = 0x2c;
    out[11] = 0x09;
    if (PROFILE == 1) {
        le16(out, (uint16_t)level);
        be16(out + 2, (uint16_t)(temp * 10));
        le16(out + 6, (uint16_t)(cond + 100));
    } else if (PROFILE == 2) {
        le16(out, (uint16_t)temp);
        be16(out + 4, (uint16_t)level);
        be16(out + 8, (uint16_t)(cond * 2));
    } else {
        le16(out, (uint16_t)level);
        be16(out + 2, (uint16_t)(temp * 10));
        le32(out + 4, (uint32_t)(cond * 256 + level + 1000));
        be16(out + 8, (uint16_t)(cond + 100));
    }
}

#if PROFILE >= 3
static int send_segment(uint16_t seq, uint8_t part, uint16_t tag, const unsigned char *bytes) {
    unsigned char frame[12 + 6 + 4];
    frame[0] = 'F';
    frame[1] = 'S';
    frame[2] = 1;
    frame[3] = 0;
    le16(frame + 4, seq);
    frame[6] = part;
    frame[7] = 2;
    le16(frame + 8, tag);
    le16(frame + 10, 6);
    memcpy(frame + 12, bytes, 6);
    le32(frame + 18, fnv(frame, 18));
    if (fwrite(frame, 1, sizeof(frame), stdout) != sizeof(frame) || fflush(stdout) != 0) return 4;
    return 0;
}
#endif

int main(void) {
    unsigned char req[22];
    for (;;) {
        size_t count = fread(req, 1, sizeof(req), stdin);
        if (count == 0 && feof(stdin)) return 0;
        if (count != sizeof(req) || req[0] != 'F' || req[1] != 'Q' ||
            req[2] != 1 || req[3] != 0 || !u16le(req + 4) || fnv(req, 18) != u32le(req + 18)) {
            fprintf(stderr, "invalid benign bench request\n");
            return 2;
        }
        int32_t level = read_case(req + 6);
        int32_t temp = read_case(req + 10);
        int32_t cond = read_case(req + 14);
        if (level < -1000 || level > 1000 || temp < -100 || temp > 100 ||
            cond < 0 || cond > 2000) {
            fprintf(stderr, "request exceeds synthetic bench range\n");
            return 3;
        }
#if PROFILE >= 3
        /* 旧采集程序：量程切换附近先送低字段，再送高字段。
           PROFILE 3 两段同属一次测量；PROFILE 4 高字段跨过一次实际更新。 */
        unsigned char payload[12];
        uint16_t seq = u16le(req + 4);
        encode(payload, level, temp, cond);
        if (send_segment(seq, 0, seq, payload) != 0) return 4;
        if (send_segment(seq, 1, (uint16_t)(seq + (PROFILE == 4 ? 1 : 0)), payload + 6) != 0) return 4;
#else
        unsigned char answer[24] = {'F', 'R', 1, 0, req[4], req[5], 12, 0};
        encode(answer + 8, level, temp, cond);
        le32(answer + 20, fnv(answer, 20));
        if (fwrite(answer, 1, sizeof(answer), stdout) != sizeof(answer) || fflush(stdout) != 0) return 4;
#endif
    }
}
