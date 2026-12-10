#include <stdbool.h>
#include <stdint.h>

#include "app.h"
#include "board.h"
#include "fsl_debug_console.h"

/* 1 ms uptime counter driven by SysTick (session-only, not Unix epoch time). */
static volatile uint32_t g_uptime_ms = 0U;

/* The bridge forwards this as a HEARTBEAT; the board has no wall clock. */
#define HEARTBEAT_INTERVAL_MS 30000U

void SysTick_Handler(void)
{
    g_uptime_ms++;
}

static void set_state_leds(bool is_occupied)
{
    /* Active-low RGB LEDs: GPIO_PortClear = ON, GPIO_PortSet = OFF. */
    GPIO_PortSet(GPIO4, 1U << BOARD_LED_BLUE_GPIO_PIN);
    if (is_occupied)
    {
        GPIO_PortClear(GPIO4, 1U << BOARD_LED_RED_GPIO_PIN);
        GPIO_PortSet(GPIO4, 1U << BOARD_LED_GREEN_GPIO_PIN);
    }
    else
    {
        GPIO_PortSet(GPIO4, 1U << BOARD_LED_RED_GPIO_PIN);
        GPIO_PortClear(GPIO4, 1U << BOARD_LED_GREEN_GPIO_PIN);
    }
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

    /* Stage 3 initial simulated state: VACANT (Green ON, Red OFF). */
    bool is_occupied = false;
    uint32_t seq     = 0U;
    uint32_t last_heartbeat_ms = 0U;
    set_state_leds(is_occupied);

    PRINTF("WAITLESS_BOOT {\"board\":\"FRDM-MCXN236\",\"fw\":\"0.1.0-sim\",\"state\":\"VACANT\",\"seq_scope\":\"session\"}\r\n");

    /* Debounce state machine (40 ms stable window: 4 samples x 10 ms). */
    uint32_t stable_state       = 1U; /* 1 = unpressed (active-low) */
    uint32_t last_sample        = 1U;
    uint32_t debounce_count     = 0U;
    const uint32_t debounce_max = 4U;

    while (1)
    {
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
                        /* Falling edge (press): toggle simulated occupancy once. */
                        is_occupied = !is_occupied;
                        seq++;
                        set_state_leds(is_occupied);

                        const char *event_type = is_occupied ? "OCCUPIED" : "VACANT";
                        PRINTF("WAITLESS_EVENT {\"v\":1,\"type\":\"%s\",\"seq\":%u,\"uptime_ms\":%u,\"source\":\"SW2_SIM\"}\r\n",
                               event_type, (unsigned int)seq, (unsigned int)g_uptime_ms);
                    }
                    stable_state = sample;
                }
            }
        }
        else
        {
            last_sample    = sample;
            debounce_count = 0U;
        }

        /* Heartbeat every 30 s. Unsigned subtraction stays correct across wrap. */
        if ((uint32_t)(g_uptime_ms - last_heartbeat_ms) >= HEARTBEAT_INTERVAL_MS)
        {
            last_heartbeat_ms = g_uptime_ms;
            PRINTF("WAITLESS_HEARTBEAT {\"v\":1,\"uptime_ms\":%u,\"fw\":\"0.1.0-sim\"}\r\n",
                   (unsigned int)g_uptime_ms);
        }

        SDK_DelayAtLeastUs(10000U, SystemCoreClock);
    }
}
