# Wiring & Calibration Notes (Placeholder)

## Current prototype (no external wiring)

- Board: NXP FRDM-MCXN236.
- `SW2` and the RGB LED are onboard; no jumper wires or external components are
  used for Stages 1–5.
- Serial output uses the onboard MCU-Link USB-UART bridge (`LPUART4` on
  `PORT1_8`/`PORT1_9`, `115200` baud). Only the USB cable is required.
- Do not add sensors or a radio until the Stage 5 bridge has been exercised with
  the simulated `SW2` input.

## Future hardware (not implemented)

- Wi-Fi/radio add-on required for direct MQTT (e.g. ESP32/CYW43439 module),
  linked over UART/SPI depending on the firmware stack.
- Occupancy sensor options: PIR / mmWave / ToF (select based on room layout and
  privacy constraints).
- Suggested bring-up once hardware exists:
  1. Verify voltage levels, pin assignments and drivers before connecting.
  2. Validate sensor readings over the serial console.
  3. Add debounce/filtering for flicker (`SENSOR_DEBOUNCE_SECONDS`).
  4. Publish heartbeat and occupancy events over MQTT with a monotonic `seq`.
  5. Calibrate threshold/delay per room and document results here.
- Photo/diagram placeholders: add board, sensor and mounting diagrams during
  hardware integration.
