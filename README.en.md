<div align="center">

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="README/assets/oxbot-duck-logo-dark.png">
  <img src="README/assets/oxbot-duck-logo-light.png" height="44" alt="Oxbot Duck">
</picture>

<p><strong>Compact Bipedal RL Robot · One Flight Controller Drives Everything</strong></p>

<p><strong>Current hardware: Duck V1 · FLOW AIO45</strong><br>
With the standard kit, you can assemble and calibrate Duck V1 and take it for its first walk.</p>

<p><strong>Optional DIY expansion · Head sensing</strong><br>
The standard kit does not include the RK3566 board, camera, ToF sensor, or dual-mic HAT.<br>
To add head sensing, buy and install the parts on the <a href="bom/README.md#radxa-bom">expansion list</a> yourself. Your duck is still a Duck V1.</p>

<p>
  <a href="https://duck.oxbot.cn/"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-config-dark.en.svg"><img src="README/assets/btn-config-light.en.svg" height="36" alt="Web Configurator"></picture></a>&nbsp;
  <a href="dashboard/assembly-tutorial/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-tutorial-dark.en.svg"><img src="README/assets/btn-tutorial-light.en.svg" height="36" alt="3D Assembly Guide"></picture></a>&nbsp;
  <a href="bom/README.md"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-bom-dark.en.svg"><img src="README/assets/btn-bom-light.en.svg" height="36" alt="BOM & Print Files"></picture></a>&nbsp;
  <a href="https://duck.oxbot.cn/#/tool/sound"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-sound-dark.en.svg"><img src="README/assets/btn-sound-light.en.svg" height="36" alt="95 Duck Calls"></picture></a>&nbsp;
  <a href="https://oxbot.cn/oxbot-duck.html"><picture><source media="(prefers-color-scheme: dark)" srcset="README/assets/btn-product-dark.en.svg"><img src="README/assets/btn-product-light.en.svg" height="36" alt="Product Page"></picture></a>
</p>

<p>
  <sub><a href="README.md" lang="zh">简体中文</a> · <strong>English</strong></sub>
</p>

</div>

---

## One Board Controls Everything

**Oxbot Duck** is a ground-up custom build inspired by Pollen Robotics’ [Microduck](https://github.com/pollen-robotics/microduck). Instead of cramming an onboard Linux single-board computer and separate servo adapter boards into the torso, Oxbot Duck integrates **50 Hz neural network inference, browser-direct servo debugging, and 3-branch bus power** onto one **FLOW AIO45** flight controller (`AT32F435`). Open the **[web configurator](https://duck.oxbot.cn/)** in desktop Chrome to assign servo IDs, run 3D-guided calibration, mix sound cues, and quantize custom ONNX policies right over USB or Bluetooth.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/bento-core-dark.en.webp">
    <img src="README/assets/bento-core-light.en.webp" width="100%" alt="FLOW AIO45 3-in-1 architecture: 50 Hz Main Controller, USB/BLE Servo Debugger, and 3-Branch Power Hub">
  </picture>
</p>

---

## Moves in Action: Real Hardware & 15 Policy Slots

<p align="center">
  <a href="README/real-motions.webp"><img src="README/real-motions.webp" width="100%" alt="Real hardware clips: walking, fall recovery, spot turns, excited emote, forward roll, and ground peck"></a>
</p>

The controller’s 8 MB of external flash holds **15 independent policy slots**. Slot `0` stores the walking gait. Slots `1–14` hold skills, expressions, and dances. You can replace a motion in Chrome while keeping the gait you’ve tuned. Firmware updates preserve the installed policies and calibration.

The repository includes [7 default ONNX policies](firmware/policies/). The web configurator offers [12 ready-to-install moves](dashboard/public/models/) and lets you pair them with [95 factory audio clips](https://duck.oxbot.cn/#/tool/sound).

---

## From Flatlay to First Walk: Kit Overview & 4-Step Build

Refined for a personal desktop 3D printer and workbench: **39 printed structural parts** (only the two orange flexible soles use `TPU-85A`; all other 37 airframe parts and 2 calibration jigs use `PLA`), held together across the entire printed airframe by **one single `PT2×6` self-tapping screw size**.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/bento-kit-dark.en.webp">
    <img src="README/assets/bento-kit-light.en.webp" width="100%" alt="Oxbot Duck complete parts flatlay and six-group BOM breakdown">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/roadmap-dark.en.svg">
    <img src="README/assets/roadmap-light.en.svg" width="100%" alt="Prepare & Print → Assemble & ID → Flash & Calibrate → First Walk">
  </picture>
</p>

1. **Prepare & Print** — Gather one `FLOW AIO45`, 15 `HD-1910` servos, 14 bearings, the 3-branch power harness, and audio parts; print body files `01–39` plus fixtures `40–41` in their supplied orientations (keep the silver center screws removed from passive servo horns for reuse).
   → [Single-robot BOM](bom/README.md#purchased) · [Grouped print list](bom/README.md#printed) · [STL directory](bom/STL/)
2. **Assemble & ID** — Follow the six-chapter, 48-step 3D animated guide from ankles to head. Load the factory sound bank over the audio board’s own USB port before closing the head shell, and **assign servo IDs individually before daisy-chaining** (right leg `10–14`, left leg `20–24`, neck/head `30–34`).
   → [Interactive 3D assembly tutorial](dashboard/assembly-tutorial/README.md) · [15-servo wiring & AIO45 solder map](bom/README.md#wiring) · [Official Wiki ↗](https://wiki.oxbot.cn/)
3. **Flash & Calibrate** — Flash the MCU firmware and install the walk policy in slot `0`. Seat the duck on the standing support and slide in the neck jig, then run the 1-second joint zero capture and two 10-second IMU poses (level + nose-down) in Chrome.
   → [Web configurator guide](dashboard/README.md) · [Firmware build & flashing](firmware/README.md)
4. **First Walk** — Remove both fixtures and verify all 15 live joint directions. Center the sticks with `CH5` off, then flip `CH5` on while supporting the torso to verify the 3-second stand-up and torque release before walking, turning, and triggering skills on level ground.
   → [ELRS channel map & first-walk checklist](firmware/README.md#first-walk)

---

## System Architecture & Hardware Anatomy

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/architecture-dark.en.svg">
    <img src="README/assets/architecture-light.en.svg" width="100%" alt="Oxbot Duck 50 Hz on-chip inference and 15-slot cartridge architecture">
  </picture>
</p>

- **Single-Arena Hot-Swapping**: A `448 KB` SRAM buffer keeps slot `0` (walk) resident in memory. Flipping a skill switch—or exceeding `55°` tilt with a fall-recovery policy installed—streams the target move from external flash in ~`75 ms`, executes it, and reloads the walk policy once upright.
- **On-Board Self-Test & Hardware Guards**: Every uploaded policy image carries CRC-32 checksums and forward-pass test vectors verified directly on the MCU before arming is permitted. Runtime guards monitor `6.6 V` battery undervoltage (initiating a controlled sit-down before releasing torque), joint travel windows, get-up stalls, and RC link timeouts.
- **Duck V1 standard kit.** The FLOW AIO45 runs the gait independently and drives the YX9100-16P audio player over UART7. [Standard parts list](bom/README.md#purchased)
- **Optional DIY expansion for Duck V1.** For vision, ToF ranging or dual-mic audio, buy a Radxa ZERO 3W (RK3566) and the additional parts separately, then assemble, wire and install the gateway yourself. The airframe and AIO45 firmware remain the same. [Extra parts](bom/README.md#radxa-bom) · [Installation guide](radxa/README.md)
- **Duck V2 (planned).** The next generation will use a different controller, with corresponding mechanical and hardware changes. The current BOM, print files and AIO45 firmware apply to Duck V1. [Hardware generations and compatibility](README/hardware-versions.md)

<details>
<summary><strong>Optional DIY wiring: FLOW AIO45 + Radxa ZERO 3W (RK3566), purchased and installed separately</strong></summary>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/radxa-wiring-dark.svg">
    <img src="README/assets/radxa-wiring-light.svg" width="100%" alt="FLOW AIO45 and Radxa ZERO 3W + ReSpeaker 2-Mics HAT + IMX219 Camera + VL53L5CX ToF companion topology">
  </picture>
</p>

<p align="center">
  <sub>See <a href="radxa/README.md"><strong><code>radxa/README.md</code></strong></a> for the 40-pin map, one-command installer, 30-minute enclosed-head CPU+NPU thermal benchmarks, and Python SDK · See <a href="bom/README.md#radxa-bom"><strong><code>bom/README.md#radxa-bom</code></strong></a> for upgrade BOM parts.</sub>
</p>

</details>

<details>
<summary><strong>Expand: Duck V1 Hardware Anatomy & Key Specifications</strong></summary>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="README/assets/hero-anatomy-dark.en.webp">
    <img src="README/assets/hero-anatomy-light.en.webp" width="100%" alt="Duck V1 hardware anatomy and key specifications">
  </picture>
</p>

</details>

<details>
<summary><strong>Expand: How Duck V1 Differs from Upstream Pollen Robotics Microduck</strong></summary>

<br>

| Dimension | Original Microduck | Duck V1 |
| --- | --- | --- |
| **Real-time controller** | Onboard RK3566 running Linux (`robotd` service) | Bare-metal C11 on `FLOW AIO45` (`AT32F435`) running at 50 Hz |
| **Airframe & actuators** | Original prints + Dynamixel XL330-series servos | 39 prints (single `PT2×6` screw spec) + 15 `FEETECH HD-1910-C001`; measured Duck V1 link inertias |
| **Training & deployment** | Microduck RL exports ONNX for the Linux filesystem | Preserves upstream CLI + 14 Oxbot tasks; Chrome quantizes ONNX into 15 external-flash slots |
| **Control & calibration** | Gamepad, companion app, and `robotctl` tools | Onboard ELRS radio; desktop Chrome over USB / BLE for servo IDs, 3D calibration & driving |
| **Head peripherals** | Camera streaming, ToF ranging, NFC, speaker | **Duck V1 standard kit:** `YX9100-16P` + `2030` speaker. Optional DIY parts (purchased and installed separately): `Radxa ZERO 3W (RK3566)` + dual-mic HAT + `IMX219` camera + `VL53L5CX` ToF + `2507` fan ([`radxa/`](radxa/README.md)) |

Deep-dive architectural & upstream notes: [Runtime comparison (`firmware-upstream.md`)](README/firmware-upstream.md) · [Training changes (`rl-upstream.md`)](README/rl-upstream.md)

</details>

---

## Developer Guide: Train Custom Policies or Attach a Host

### 1. Train, Verify, and Flash a New Move in Three Steps

[`rl/`](rl/README.md) registers **[14 Oxbot task recipes](rl/README.md#tasks)** on `mjlab` and `rsl_rl`, matching the printed Duck V1 shell visuals, rebuilt shoe/sole collision hulls, ~`830 g` measured link inertias, and `FEETECH HD-1910` actuator dynamics. For example, to train the ground-peck policy ([`oxduck_pick_env_cfg.py`](rl/src/mjlab_microduck/tasks/oxduck_pick_env_cfg.py)):

```sh
cd rl && uv sync --locked

# 1. Train (for a quick CPU smoke test, pass: --gpu-ids None --env.scene.num-envs 64 --agent.max-iterations 5)
uv run train Mjlab-GroundPick-Flat-OxDuck --gpu-ids 0 --env.scene.num-envs 4096

# 2. Export ONNX with baked-in observation normalizers (61 in → 4×Gemm/ELU → 14 out) and verify step-by-step parity
uv run scripts/export.py Mjlab-GroundPick-Flat-OxDuck --checkpoint-file <model.pt> --onnx-file pick.onnx --num-envs 1 --device cpu
uv run scripts/check_oxbot_onnx.py Mjlab-GroundPick-Flat-OxDuck pick.onnx --steps 100 --checkpoint <model.pt>
```

**3. Write to an action slot**: Open **Models → Moves you trained** in the web configurator, select `pick.onnx`, apply the ground-peck template, and install directly over USB or Bluetooth—or package from the CLI with [`firmware/tools/export_model.py`](firmware/README.md#models) and upload via `onboard.py model upload`.

### 2. Repository Map & Verification Commands

```text
duck/
├── bom/                      # Single-robot BOM, print tables, 15-servo chain & AIO45 solder map
│   └── STL/                  # Numbered body prints (01–39), fixtures (40–41), and part credits
├── firmware/                 # Bare-metal C11 firmware for FLOW AIO45 (AT32F435, CMake + Ninja)
│   ├── src/                  # 50 Hz gait state machine, attitude filter, int8/fp16 inference & drivers
│   ├── policies/             # 7 default ONNX policies (walk, pick, roll, getup, sit, excited, shy)
│   ├── tools/                # onboard.py host CLI, export_model.py quantizer & DFU flash tools
│   └── docs/protocol.md      # Unified USB / BLE / UART7 binary protocol spec (all 21 opcodes)
├── dashboard/                # Desktop Chrome web configurator & 3D tutorial (Web Serial / BLE, :5173)
│   ├── assembly-tutorial/    # Same-origin 6-chapter, 48-step 3D voiceover assembly & calibration app
│   └── public/               # MCU firmware, 12 moves and 95 MP3s. 3D models and tutorial audio load from the CDN.
├── radxa/                    # Optional head RK3566 (Radxa ZERO 3W) companion stack (audio/I2C overlays, camera/ToF & AIO45 SDK)
│   ├── drivers/              # Armbian / Radxa OS device-tree overlays and TLV320AIC3x / i2c-gpio DKMS kernel sources
│   └── src/oxduck_radxa/     # 1.5 Mbaud OX protocol client, 10 Hz DRIVE session, 95-track cue follower, camera & ToF wrappers
├── rl/                       # Reinforcement learning package (Python 3.12 + uv + mjlab + rsl_rl)
│   └── src/mjlab_microduck/  # current and legacy Oxbot MJCF profiles, HD-1910 parameters & 14 registered tasks
└── README/                   # Bento cards, adaptive light/dark diagrams (assets/) & upstream comparisons
```

| Module | Local build & test suite |
| --- | --- |
| **Onboard firmware** [`firmware/`](firmware/README.md) | `cd firmware && python3 scripts/fetch_deps.py && cmake --preset host && cmake --build --preset host && ctest --preset host` |
| **Web configurator & 3D tutorial** [`dashboard/`](dashboard/README.md) | `cd dashboard && npm ci && npm run lint && npm test && npm run dev` |
| **RK3566 companion brain** [`radxa/`](radxa/README.md) | `uv run --no-project --with pytest pytest radxa/tests -v` (on-board setup: `cd radxa && sudo sh install.sh`) |
| **RL training** [`rl/`](rl/README.md) | `cd rl && uv sync --locked && uv run --locked --with pytest pytest tests/` |

---

## Credits & Licenses

Oxbot Duck’s overall form factor and reinforcement learning workflow build upon Pollen Robotics’ open-source [Microduck](https://github.com/pollen-robotics/microduck) and [Microduck RL](https://github.com/pollen-robotics/microduck_rl)—with thanks to the Pollen Robotics team.

Each component in this repository carries its own license:

- **RL software and MJCF descriptions**: [Apache License 2.0](rl/LICENSE), retaining upstream copyright and [NOTICE attributions](rl/NOTICE).
- **Mechanical designs, printable STLs, and derived simulation meshes**: [CC BY-NC-SA 4.0](LICENSES/CC-BY-NC-SA-4.0.txt) (Attribution–NonCommercial–ShareAlike). Retain author credits, note modifications, and share adaptations under the same license; see [part-specific credits](bom/STL/ATTRIBUTION.md) and [upstream model coverage](rl/LICENSE-MODELS.md).
- **Original FLOW AIO45 firmware & RK3566 companion userspace code**: [CC BY-NC-SA 4.0](LICENSES/CC-BY-NC-SA-4.0.txt); bundled third-party MCU library notices are reproduced in [firmware/LICENSES.txt](firmware/LICENSES.txt), and RK3566 device-tree overlay (MIT) / out-of-tree Linux DKMS driver (GPL-2.0) boundaries are documented in [radxa/LICENSES.md](radxa/LICENSES.md).
- **Web configurator and trained policies**: Original Oxbot Duck configurator and tutorial code, bundled ONNX weights and converted board policies use [CC BY-NC-SA 4.0](LICENSES/CC-BY-NC-SA-4.0.txt). Third-party dependencies, trademarks, promotional materials and CDN assets retain their respective terms.
- **Factory sound bank**: Tracks `009–095` derive from Pollen Robotics (Apache-2.0), while Mandarin system clips `001–008` are excluded from the Apache grant; see [sound-bank notices](dashboard/public/sounds/NOTICE.txt).
