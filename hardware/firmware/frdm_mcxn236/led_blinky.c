#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "app.h"
#include "board.h"
#include "fsl_debug_console.h"
#include "fsl_lpuart.h"

/* 1 ms uptime counter driven by SysTick (session-only, not Unix epoch time). */
static volatile uint32_t g_uptime_ms = 0U;

/* The bridge forwards this as a HEARTBEAT; the board has no wall clock. */
#define HEARTBEAT_INTERVAL_MS 30000U
#define FW_VERSION            "0.2.0-sim"

/* SW2 gestures: 1 click = occupancy toggle, 2 = CALL_NEXT, 3 = START,
 * 4 = COMPLETE, hold >= 1.5 s = SKIP. Five or more clicks are ignored. */
#define LONG_PRESS_MS   1500U
#define CLICK_WINDOW_MS 450U

/* WAITLESS_STATE lines from the bridge are short; ignore longer input. */
#define RX_LINE_MAX   256U
#define RX_RING_SIZE  512U /* power of two */
#define STATE_PREFIX  "WAITLESS_STATE "

typedef enum
{
    LED_MODE_IDLE = 0,    /* Green: room vacant, no active call/consultation */
    LED_MODE_CALLED,      /* Blue: a patient is being called */
    LED_MODE_IN_CONSULT,  /* Red: consultation in progress */
    LED_MODE_OFFLINE      /* Blue blink: bridge or API is not connected */
} led_mode_t;

static led_mode_t g_led_mode = LED_MODE_IDLE;

/* RX ring: written by LP_FLEXCOMM4_IRQHandler, read by the main loop. */
static volatile uint8_t g_rx_ring[RX_RING_SIZE];
static volatile uint16_t g_rx_head = 0U;
static volatile uint16_t g_rx_tail = 0U;
static volatile bool g_rx_overrun = false;

static char g_rx_line[RX_LINE_MAX];
static size_t g_rx_len = 0U;
static bool g_rx_discard = false;

void SysTick_Handler(void)
{
    g_uptime_ms++;
}

static void set_led_mode(led_mode_t mode, uint32_t uptime_ms)
{
    uint32_t all_leds = (1U << BOARD_LED_RED_GPIO_PIN) | (1U << BOARD_LED_GREEN_GPIO_PIN) |
                        (1U << BOARD_LED_BLUE_GPIO_PIN);

    /* Active-low RGB LEDs: GPIO_PortClear = ON, GPIO_PortSet = OFF. */
    GPIO_PortSet(GPIO4, all_leds);

    switch (mode)
    {
        case LED_MODE_IN_CONSULT:
            GPIO_PortClear(GPIO4, 1U << BOARD_LED_RED_GPIO_PIN);
            break;
        case LED_MODE_CALLED:
            GPIO_PortClear(GPIO4, 1U << BOARD_LED_BLUE_GPIO_PIN);
            break;
        case LED_MODE_OFFLINE:
            if (((uptime_ms / 500U) % 2U) == 0U)
            {
                GPIO_PortClear(GPIO4, 1U << BOARD_LED_BLUE_GPIO_PIN);
            }
            break;
        case LED_MODE_IDLE:
        default:
            GPIO_PortClear(GPIO4, 1U << BOARD_LED_GREEN_GPIO_PIN);
            break;
    }
}

/* Minimal JSON field readers: the state payload is flat and short, so a full
 * parser would be unnecessary code on the target. */
static const char *json_value_start(const char *json, const char *key)
{
    char needle[24];
    size_t key_len = strlen(key);

    if ((key_len + 4U) > sizeof(needle))
    {
        return NULL;
    }
    needle[0] = '"';
    memcpy(&needle[1], key, key_len);
    needle[key_len + 1U] = '"';
    needle[key_len + 2U] = ':';
    needle[key_len + 3U] = '\0';

    const char *found = strstr(json, needle);
    if (found == NULL)
    {
        return NULL;
    }
    return found + key_len + 3U;
}

static bool json_get_bool(const char *json, const char *key, bool fallback)
{
    const char *value = json_value_start(json, key);
    if (value == NULL)
    {
        return fallback;
    }
    if (strncmp(value, "true", 4U) == 0)
    {
        return true;
    }
    if (strncmp(value, "false", 5U) == 0)
    {
        return false;
    }
    return fallback;
}

static bool json_get_string(const char *json, const char *key, char *out, size_t out_size)
{
    const char *value = json_value_start(json, key);
    size_t index = 0U;

    if ((value == NULL) || (*value != '"') || (out_size == 0U))
    {
        return false;
    }
    value++;
    while ((*value != '\0') && (*value != '"'))
    {
        if ((index + 1U) < out_size)
        {
            out[index++] = *value;
        }
        value++;
    }
    if (*value != '"')
    {
        return false;
    }
    out[index] = '\0';
    return true;
}

/*
 * WAITLESS_STATE {"v":1,"room":"OPD-1","online":true,"occupancy":"VACANT",
 *                 "status":"IDLE","token":3}
 * status is IDLE | CALLED | IN_CONSULTATION; online=false means the bridge or
 * API is unreachable, so the board shows the offline blink.
 */
static void apply_state_line(const char *line)
{
    const char *json = line + strlen(STATE_PREFIX);
    bool online = json_get_bool(json, "online", false);
    char status[24];
    char occupancy[16];

    status[0] = '\0';
    occupancy[0] = '\0';
    (void)json_get_string(json, "status", status, sizeof(status));
    (void)json_get_string(json, "occupancy", occupancy, sizeof(occupancy));

    if (!online)
    {
        g_led_mode = LED_MODE_OFFLINE;
    }
    else if (strcmp(status, "IN_CONSULTATION") == 0)
    {
        g_led_mode = LED_MODE_IN_CONSULT;
    }
    else if (strcmp(status, "CALLED") == 0)
    {
        g_led_mode = LED_MODE_CALLED;
    }
    else if (strcmp(occupancy, "OCCUPIED") == 0)
    {
        g_led_mode = LED_MODE_IN_CONSULT;
    }
    else
    {
        g_led_mode = LED_MODE_IDLE;
    }
}

static void rx_byte_push(uint8_t ch)
{
    uint16_t next = (uint16_t)((g_rx_head + 1U) & (RX_RING_SIZE - 1U));

    if (next == g_rx_tail)
    {
        /* Ring full: remember it so the main loop drops the partial line. */
        g_rx_overrun = true;
        return;
    }
    g_rx_ring[g_rx_head] = ch;
    g_rx_head = next;
}

/*
 * LPUART4 RX interrupt. The debug console already enables the receiver and
 * its 8-byte FIFO, but the main loop blocks for 10 ms and during PRINTF, so
 * polling would lose bytes. The ring has one writer (this ISR) and one
 * reader (the main loop), so no lock is needed.
 */
void LP_FLEXCOMM4_IRQHandler(void)
{
    const uint32_t error_flags = (uint32_t)kLPUART_RxOverrunFlag | (uint32_t)kLPUART_NoiseErrorFlag |
                                 (uint32_t)kLPUART_FramingErrorFlag | (uint32_t)kLPUART_ParityErrorFlag;
    uint32_t flags = LPUART_GetStatusFlags(LPUART4);

    if ((flags & error_flags) != 0U)
    {
        (void)LPUART_ClearStatusFlags(LPUART4, error_flags);
    }

    while ((LPUART_GetStatusFlags(LPUART4) & (uint32_t)kLPUART_RxDataRegFullFlag) != 0U)
    {
        rx_byte_push(LPUART_ReadByte(LPUART4));
    }
}

/* Turn buffered bytes into complete lines and apply WAITLESS_STATE lines. */
static void poll_serial_input(void)
{
    if (g_rx_overrun)
    {
        /* Bytes were lost: drop the partial line so corrupt state is ignored. */
        g_rx_overrun = false;
        g_rx_len = 0U;
        g_rx_discard = true;
    }

    while (g_rx_tail != g_rx_head)
    {
        uint8_t ch = g_rx_ring[g_rx_tail];
        g_rx_tail = (uint16_t)((g_rx_tail + 1U) & (RX_RING_SIZE - 1U));

        if (g_rx_discard)
        {
            if (ch == (uint8_t)'\n')
            {
                g_rx_discard = false;
            }
            continue;
        }
        if (ch == (uint8_t)'\r')
        {
            continue;
        }
        if (ch == (uint8_t)'\n')
        {
            g_rx_line[g_rx_len] = '\0';
            if (strncmp(g_rx_line, STATE_PREFIX, strlen(STATE_PREFIX)) == 0)
            {
                apply_state_line(g_rx_line);
            }
            g_rx_len = 0U;
            continue;
        }
        if ((g_rx_len + 1U) < RX_LINE_MAX)
        {
            g_rx_line[g_rx_len++] = (char)ch;
        }
        else
        {
            /* Overlong line: ignore it and the rest of the line. */
            g_rx_discard = true;
            g_rx_len = 0U;
        }
    }
}

static void emit_command(const char *name, uint32_t cmd_seq)
{
    PRINTF("WAITLESS_CMD {\"v\":1,\"cmd\":\"%s\",\"seq\":%u,\"uptime_ms\":%u}\r\n", name,
           (unsigned int)cmd_seq, (unsigned int)g_uptime_ms);
}

int main(void)
{
    BOARD_InitHardware();

    /* Configure SysTick for a 1 ms tick so each event carries uptime_ms. */
    (void)SysTick_Config(SystemCoreClock / 1000U);

    /* Configure SW2 pin (GPIO0, Pin 20) as digital input (active-low). */
    gpio_pin_config_t sw2_config = {
        .pinDirection = kGPIO_DigitalInput,
        .outputLogic  = 0U,
    };
    GPIO_PinInit(BOARD_SW2_GPIO, BOARD_SW2_GPIO_PIN, &sw2_config);

    /* Configure RGB LED pins on GPIO4 (17=Blue, 18=Red, 19=Green) as outputs. */
    gpio_pin_config_t led_config = {
        .pinDirection = kGPIO_DigitalOutput,
        .outputLogic  = 1U, /* Active-low: 1 = OFF */
    };
    GPIO_PinInit(GPIO4, BOARD_LED_BLUE_GPIO_PIN, &led_config);
    GPIO_PinInit(GPIO4, BOARD_LED_RED_GPIO_PIN, &led_config);
    GPIO_PinInit(GPIO4, BOARD_LED_GREEN_GPIO_PIN, &led_config);

    /* Receive WAITLESS_STATE lines in the background (see IRQ handler). */
    LPUART_EnableInterrupts(LPUART4, (uint32_t)kLPUART_RxDataRegFullInterruptEnable);
    NVIC_SetPriority(LP_FLEXCOMM4_IRQn, 2U);
    EnableIRQ(LP_FLEXCOMM4_IRQn);

    /* Boot state: VACANT (Green ON, Red OFF) until the bridge pushes state. */
    bool is_occupied = false;
    uint32_t event_seq = 0U;
    uint32_t cmd_seq = 0U;
    uint32_t last_heartbeat_ms = 0U;
    g_led_mode = LED_MODE_IDLE;
    set_led_mode(g_led_mode, g_uptime_ms);

    PRINTF("WAITLESS_BOOT {\"board\":\"FRDM-MCXN236\",\"fw\":\"" FW_VERSION
           "\",\"state\":\"VACANT\",\"seq_scope\":\"session\"}\r\n");

    /* Debounce state machine (40 ms stable window: 4 samples x 10 ms). */
    uint32_t stable_state = 1U; /* 1 = unpressed (active-low) */
    uint32_t last_sample = 1U;
    uint32_t debounce_count = 0U;
    const uint32_t debounce_max = 4U;

    /* Button gesture state. */
    uint32_t press_start_ms = 0U;
    uint32_t last_click_ms = 0U;
    uint32_t click_count = 0U;
    bool long_press_fired = false;

    while (1)
    {
        poll_serial_input();

        uint32_t sample = GPIO_PinRead(BOARD_SW2_GPIO, BOARD_SW2_GPIO_PIN);

        if (sample == last_sample)
        {
            if (debounce_count < debounce_max)
            {
                debounce_count++;
                if ((debounce_count == debounce_max) && (sample != stable_state))
                {
                    if ((stable_state == 1U) && (sample == 0U))
                    {
                        /* Falling edge (press). */
                        press_start_ms = g_uptime_ms;
                        long_press_fired = false;
                    }
                    else if ((stable_state == 0U) && (sample == 1U))
                    {
                        /* Rising edge (release): remember the click. */
                        if (!long_press_fired)
                        {
                            click_count++;
                            last_click_ms = g_uptime_ms;
                        }
                    }
                    stable_state = sample;
                }
            }
        }
        else
        {
            last_sample = sample;
            debounce_count = 0U;
        }

        bool pressed = (stable_state == 0U);

        /* Hold SW2 for >= 1.5 s: SKIP command (fires once per press). */
        if (pressed && !long_press_fired && ((uint32_t)(g_uptime_ms - press_start_ms) >= LONG_PRESS_MS))
        {
            long_press_fired = true;
            click_count = 0U;
            cmd_seq++;
            emit_command("SKIP", cmd_seq);
        }

        /* Resolve a click sequence once the multi-click window closes. */
        if (!pressed && !long_press_fired && (click_count > 0U) &&
            ((uint32_t)(g_uptime_ms - last_click_ms) >= CLICK_WINDOW_MS))
        {
            uint32_t clicks = click_count;
            click_count = 0U;

            if (clicks == 1U)
            {
                /* Single click keeps the original behaviour: toggle occupancy. */
                is_occupied = !is_occupied;
                event_seq++;
                g_led_mode = is_occupied ? LED_MODE_IN_CONSULT : LED_MODE_IDLE;

                const char *event_type = is_occupied ? "OCCUPIED" : "VACANT";
                PRINTF("WAITLESS_EVENT {\"v\":1,\"type\":\"%s\",\"seq\":%u,\"uptime_ms\":%u,\"source\":\"SW2_SIM\"}\r\n",
                       event_type, (unsigned int)event_seq, (unsigned int)g_uptime_ms);
            }
            else
            {
                const char *cmd = NULL;
                if (clicks == 2U)
                {
                    cmd = "CALL_NEXT";
                }
                else if (clicks == 3U)
                {
                    cmd = "START";
                }
                else if (clicks == 4U)
                {
                    cmd = "COMPLETE";
                }
                if (cmd != NULL)
                {
                    cmd_seq++;
                    emit_command(cmd, cmd_seq);
                }
            }
        }

        /* Applied every loop so the offline blink keeps toggling. */
        set_led_mode(g_led_mode, g_uptime_ms);

        /* Heartbeat every 30 s. Unsigned subtraction stays correct across wrap. */
        if ((uint32_t)(g_uptime_ms - last_heartbeat_ms) >= HEARTBEAT_INTERVAL_MS)
        {
            last_heartbeat_ms = g_uptime_ms;
            PRINTF("WAITLESS_HEARTBEAT {\"v\":1,\"uptime_ms\":%u,\"fw\":\"" FW_VERSION "\"}\r\n",
                   (unsigned int)g_uptime_ms);
        }

        SDK_DelayAtLeastUs(10000U, SystemCoreClock);
    }
}
