# Licenses — Oxbot Duck RK3566 Companion Module (`radxa/`)

This directory contains three distinct components with clearly separated open-source license boundaries:

## 1. Userspace Companion SDK, CLI, Scripts & Documentation
- **Paths**: `src/oxduck_radxa/`, `tests/`, `thermal/`, `systemd/`, `install.sh`, `pyproject.toml`, `README.md`
- **License**: **[CC BY-NC-SA 4.0](../LICENSES/CC-BY-NC-SA-4.0.txt)** (matching the original Oxbot Duck FLOW AIO45 firmware in `../firmware/`).

## 2. Device Tree Overlays
- **Paths**: `drivers/overlays/*.dts`
- **License**: **[MIT License](../LICENSES/MIT-Seeed.txt)** (`SPDX-License-Identifier: MIT`).
- **Attribution**: `oxduck-respeaker-*.dts` are adapted from `overlays/rpi/respeaker-2mic-v2_0-overlay.dts` in [`Seeed-Studio/seeed-linux-dtoverlays`](https://github.com/Seeed-Studio/seeed-linux-dtoverlays) (`Copyright (C) 2024 Seeed Studio`, MIT License).

## 3. Out-of-Tree Linux Kernel DKMS Modules
- **Paths**: `drivers/dkms-tlv320aic3x/` and `drivers/dkms-i2c-gpio/`
- **License**: **[GNU General Public License v2.0 only](../LICENSES/GPL-2.0-only.txt) (`GPL-2.0-only`)**.
- **Origin & Integrity**: These files are unmodified upstream Linux 6.1 kernel driver sources (`sound/soc/codecs/tlv320aic3x*.{c,h}` from Linux `v6.1.115` / `armbian/linux-rockchip` `rk-6.1-rkr5.1`, and `drivers/i2c/busses/i2c-gpio.c` from Linux `v6.1.84` / Radxa `linux-6.1-stan-rkr4.1`), packaged solely so DKMS can build loadable `.ko` kernel modules on vendor kernels that leave `CONFIG_SND_SOC_TLV320AIC3X_I2C` or `CONFIG_I2C_GPIO` unset. Userspace Python tools interact only through standard Linux syscalls (`/dev/i2c-*`, ALSA, V4L2, `/dev/ttyS*`).
