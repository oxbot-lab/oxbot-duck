#!/bin/sh
# Oxbot Duck RK3566 (Radxa ZERO 3W) one-command board setup.
# Supports both:
#   - Armbian (6.1.x-vendor-rk35xx, /boot/armbianEnv.txt)
#   - Radxa Official OS / Debian 12 rsdk (6.1.x, /boot/extlinux/extlinux.conf)
#
# What it configures:
#   1. Builds/verifies DKMS kernel modules (`snd-soc-tlv320aic3x-i2c` & `i2c-gpio` when absent)
#   2. Compiles device-tree overlays enabling:
#      - UART4 M1 (`/dev/ttyS4` on pins 16/18 -> FLOW AIO45 GPS header UART7 @ 1.5 Mbaud)
#      - Software I2C (`i2c-pin3-5` on pins 3/5 -> TLV320AIC3104 @ 0x18 + VL53L5CX ToF @ 0x29,
#        preserving hardware I2C3 M1 for the onboard FUSB302 USB-C chip!)
#      - ReSpeaker 2-Mics Pi HAT V2.0 (`I2S3 M0` on pins 12/35/38/40)
#      - IMX219 MIPI CSI camera & RK3566 RKNPU
#   3. Dry-runs `fdtoverlay` against the live base DTB before atomically updating boot config
#   4. Installs `/usr/local/bin/oxduck-radxa` + factory 95-track sound bank into `/opt/oxbot-duck`
#   5. Optionally stops legacy standalone Microduck services and enables `oxduck-companion.service`
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
K=$(uname -r)
INSTALL_ROOT=/opt/oxbot-duck
ENABLE_SERVICE=0
ENABLE_USB_GADGET=0
REBUILD_DKMS=0

for arg in "$@"; do
  case "$arg" in
    --enable-service) ENABLE_SERVICE=1 ;;
    --enable-usb-gadget) ENABLE_USB_GADGET=1 ;;
    --rebuild-dkms) REBUILD_DKMS=1 ;;
    -h|--help)
      echo "Usage: sudo sh install.sh [--enable-service] [--enable-usb-gadget] [--rebuild-dkms]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

[ "$(id -u)" = 0 ] || { echo "请使用 root 或 sudo 运行：sudo sh install.sh" >&2; exit 1; }
command -v dtc >/dev/null || { echo "缺少 dtc (device-tree-compiler)：apt install device-tree-compiler" >&2; exit 1; }
command -v fdtoverlay >/dev/null || { echo "缺少 fdtoverlay：apt install device-tree-compiler" >&2; exit 1; }

build_dkms_if_needed() {
  mod_name="$1"
  pkg_name="$2"
  pkg_ver="$3"
  src_dir="$4"

  if [ "$REBUILD_DKMS" = 0 ] && modinfo "$mod_name" >/dev/null 2>&1; then
    echo "[DKMS] 内核模块 $mod_name 已就绪：$(modinfo -F filename "$mod_name")"
    return 0
  fi

  command -v dkms >/dev/null || { echo "缺少 dkms：apt install dkms" >&2; exit 1; }
  [ -d "/lib/modules/$K/build" ] || { echo "缺少内核头文件：apt install linux-headers-$K" >&2; exit 1; }

  rm -f "/lib/modules/$K/updates/$mod_name.ko" "/lib/modules/$K/updates/snd-soc-tlv320aic3x.ko"
  if dkms status -m "$pkg_name" -v "$pkg_ver" 2>/dev/null | grep -q .; then
    dkms remove -m "$pkg_name" -v "$pkg_ver" --all
  fi
  rm -rf "/usr/src/$pkg_name-$pkg_ver"
  mkdir -p "/usr/src/$pkg_name-$pkg_ver"
  cp "$src_dir"/* "/usr/src/$pkg_name-$pkg_ver/"
  dkms add -m "$pkg_name" -v "$pkg_ver"
  dkms build -m "$pkg_name" -v "$pkg_ver"
  dkms install -m "$pkg_name" -v "$pkg_ver"
  depmod -a "$K"
  echo "[DKMS] 已编译安装 $mod_name -> $(modinfo -F filename "$mod_name")"
}

# 1. Ensure kernel modules exist for current running kernel
build_dkms_if_needed "i2c-gpio" "i2c-gpio-ext" "6.1.84" "$HERE/drivers/dkms-i2c-gpio"
build_dkms_if_needed "snd-soc-tlv320aic3x-i2c" "tlv320aic3x" "6.1.115" "$HERE/drivers/dkms-tlv320aic3x"

# 2. Compile overlays & validate with fdtoverlay before touching boot config
STAMP=$(date +%Y%m%d-%H%M%S)
TMP_DTB=$(mktemp /tmp/oxduck-dtb.XXXXXX)
trap 'rm -f "$TMP_DTB"' EXIT

if [ -f /boot/armbianEnv.txt ]; then
  echo "[系统识别] Armbian (/boot/armbianEnv.txt)"
  FDT_REL=$(awk -F= '/^fdtfile=/{print $2}' /boot/armbianEnv.txt | head -1)
  [ -n "$FDT_REL" ] || FDT_REL="rockchip/rk3566-radxa-zero3.dtb"
  BASE_DTB="/boot/dtb/$FDT_REL"
  [ -f "$BASE_DTB" ] || { echo "未找到底板 DTB：$BASE_DTB" >&2; exit 1; }

  OV_PREFIX=$(awk -F= '/^overlay_prefix=/{print $2}' /boot/armbianEnv.txt | head -1)
  [ -n "$OV_PREFIX" ] || OV_PREFIX="rk3568"
  OV_DIR="/boot/dtb/rockchip/overlay"

  resolve_armbian_ov() {
    name="$1"
    if [ -f "$OV_DIR/${OV_PREFIX}-${name}.dtbo" ]; then
      echo "$OV_DIR/${OV_PREFIX}-${name}.dtbo"
    elif [ -f "$OV_DIR/${name}.dtbo" ]; then
      echo "$OV_DIR/${name}.dtbo"
    else
      return 1
    fi
  }

  UART_DTBO=$(resolve_armbian_ov "uart4-m1") || { echo "未找到 uart4-m1 overlay" >&2; exit 1; }
  CAM_DTBO=$(resolve_armbian_ov "radxa-zero3-rpi-camera-v2") || { echo "未找到 radxa-zero3-rpi-camera-v2 overlay" >&2; exit 1; }
  NPU_DTBO=$(resolve_armbian_ov "npu-enable") || NPU_DTBO=""

  mkdir -p /boot/overlay-user
  USER_DTBO="/boot/overlay-user/oxduck-respeaker.dtbo"
  dtc -@ -q -I dts -O dtb -o "$USER_DTBO" "$HERE/drivers/overlays/oxduck-respeaker-armbian.dts"

  if [ -n "$NPU_DTBO" ]; then
    fdtoverlay -i "$BASE_DTB" -o "$TMP_DTB" "$UART_DTBO" "$CAM_DTBO" "$NPU_DTBO" "$USER_DTBO"
    WANT_OVERLAYS="uart4-m1 radxa-zero3-rpi-camera-v2 npu-enable"
  else
    fdtoverlay -i "$BASE_DTB" -o "$TMP_DTB" "$UART_DTBO" "$CAM_DTBO" "$USER_DTBO"
    WANT_OVERLAYS="uart4-m1 radxa-zero3-rpi-camera-v2"
  fi
  echo "[Overlay 预演] fdtoverlay 合并校验通过（UART4 + IMX219 + NPU + 软件 I2C + ReSpeaker 声卡）"

  cp -a /boot/armbianEnv.txt "/boot/armbianEnv.txt.bak.$STAMP"
  TMP_ENV="/boot/armbianEnv.txt.new.$$"
  awk -v ov="$WANT_OVERLAYS" '
    /^overlays=/ { next }
    /^user_overlays=/ { next }
    { print }
    END {
      print "overlays=" ov
      print "user_overlays=oxduck-respeaker"
    }
  ' /boot/armbianEnv.txt > "$TMP_ENV"
  sync "$TMP_ENV" 2>/dev/null || sync
  mv "$TMP_ENV" /boot/armbianEnv.txt
  sync

elif [ -d /boot/dtbo ] && command -v u-boot-update >/dev/null 2>&1; then
  echo "[系统识别] Radxa Official OS / rsdk (/boot/dtbo + extlinux)"
  cp -a /boot/extlinux/extlinux.conf "/boot/extlinux/extlinux.conf.bak.$STAMP" 2>/dev/null || true

  for builtin in rk3568-uart4-m1 radxa-zero3-radxa-camera-8m rk3568-npu-enable; do
    if [ -f "/boot/dtbo/${builtin}.dtbo.disabled" ]; then
      mv "/boot/dtbo/${builtin}.dtbo.disabled" "/boot/dtbo/${builtin}.dtbo"
    fi
  done

  dtc -@ -q -I dts -O dtb -o /boot/dtbo/radxa-zero3-i2c-gpio-pin3-5.dtbo "$HERE/drivers/overlays/oxduck-i2c-pin3-5.dts"
  dtc -@ -q -I dts -O dtb -o /boot/dtbo/radxa-zero3-respeaker-2mic-v2.dtbo "$HERE/drivers/overlays/oxduck-respeaker-rsdk.dts"

  BASE_DTB=$(ls /boot/dtbs/"$K"/rockchip/rk3566-radxa-zero-3w*.dtb /boot/dtb/rockchip/rk3566-radxa-zero-3w*.dtb 2>/dev/null | head -1 || true)
  if [ -n "$BASE_DTB" ] && [ -f "$BASE_DTB" ]; then
    fdtoverlay -i "$BASE_DTB" -o "$TMP_DTB" /boot/dtbo/*.dtbo
    echo "[Overlay 预演] fdtoverlay 合并校验通过"
  fi
  u-boot-update
else
  echo "无法识别当前系统的启动加载器配置（未找到 /boot/armbianEnv.txt 或 /boot/dtbo）" >&2
  exit 1
fi

# 3. Stop conflicting legacy standalone-Linux services (preserve usb-gadget & rkaiq_3A!)
for legacy_svc in \
  robotd.service \
  mediad.service \
  tofd.service \
  configd.service \
  btd.service \
  padd.service \
  updaterd.service \
  duck-console-zh.service \
  microduck-voice.service \
  microduck-network.service \
  microduck-network-ble.service \
  microduck-console-deploy.path \
  microduck-media.path \
  microduck-power.path; do
  if systemctl list-unit-files "$legacy_svc" 2>/dev/null | grep -q "$legacy_svc"; then
    systemctl disable --now "$legacy_svc" 2>/dev/null || true
    echo "[服务清理] 已停用旧版独立模式服务：$legacy_svc"
  fi
done

# 3b. Brand board hostname as oxbot-duck-<id> when still on default or legacy hostname
CUR_HOST=$(hostname 2>/dev/null || cat /etc/hostname 2>/dev/null || echo "")
NEW_HOST=""
case "$CUR_HOST" in
  microduck-*)
    NEW_HOST="oxbot-duck-${CUR_HOST#microduck-}"
    ;;
  radxa*|armbian|localhost|"")
    MID=$(head -c 32 /etc/machine-id 2>/dev/null | tail -c 4 | tr 'A-F' 'a-f')
    [ -n "$MID" ] || MID="rk35"
    NEW_HOST="oxbot-duck-$MID"
    ;;
esac
if [ -n "$NEW_HOST" ] && [ "$NEW_HOST" != "$CUR_HOST" ]; then
  if command -v hostnamectl >/dev/null 2>&1; then
    hostnamectl set-hostname --static "$NEW_HOST" 2>/dev/null || echo "$NEW_HOST" > /etc/hostname
  else
    echo "$NEW_HOST" > /etc/hostname
    hostname "$NEW_HOST" 2>/dev/null || true
  fi
  if [ -f /etc/hosts ]; then
    sed -i "s/\b$CUR_HOST\b/$NEW_HOST/g" /etc/hosts 2>/dev/null || true
    grep -q "$NEW_HOST" /etc/hosts || printf "127.0.1.1\t%s\n" "$NEW_HOST" >> /etc/hosts
  fi
  echo "[主机命名] 已将主机名规范为：$NEW_HOST ($NEW_HOST.local)"
fi
if command -v hostnamectl >/dev/null 2>&1; then
  hostnamectl set-hostname --pretty "Oxbot Duck RK3566" 2>/dev/null || true
fi
if [ -f /etc/bluetooth/main.conf ] && ! grep -q "^Name *= *Oxbot Duck RK3566" /etc/bluetooth/main.conf; then
  sed -i '/^Name *=/d' /etc/bluetooth/main.conf
  sed -i 's/^\[General\]/[General]\nName = Oxbot Duck RK3566/' /etc/bluetooth/main.conf
fi
# Disable AIC8800 Wi-Fi power-save so wlan0 never drops under streaming or idle transitions
if [ -d /etc/NetworkManager/conf.d ]; then
  printf "[connection]\nwifi.powersave = 2\n" > /etc/NetworkManager/conf.d/99-oxduck-wifi-powersave-off.conf
fi

# 4. Install oxduck-radxa SDK, CLI wrapper, and 95-track sound bank (for onboard ReSpeaker speaker)
mkdir -p "$INSTALL_ROOT/radxa"
rm -rf "$INSTALL_ROOT/dashboard"
cp -R "$HERE/src" "$HERE/thermal" "$HERE/pyproject.toml" "$INSTALL_ROOT/radxa/"
if [ -d "$HERE/../dashboard/public/sounds" ]; then
  mkdir -p "$INSTALL_ROOT/sounds"
  cp -f "$HERE/../dashboard/public/sounds/"*.MP3 "$INSTALL_ROOT/sounds/" 2>/dev/null || true
  cp -f "$HERE/../dashboard/public/sounds/"*.mp3 "$INSTALL_ROOT/sounds/" 2>/dev/null || true
  echo "[音库部署] 已同步 95 段出厂音库至 $INSTALL_ROOT/sounds"
fi

cat > /usr/local/bin/oxduck-radxa <<'EOF'
#!/bin/sh
export PYTHONPATH="/opt/oxbot-duck/radxa/src${PYTHONPATH:+:$PYTHONPATH}"
exec python3 -m oxduck_radxa.cli "$@"
EOF
chmod +x /usr/local/bin/oxduck-radxa

TARGET_USER="${SUDO_USER:-radxa}"
if id "$TARGET_USER" >/dev/null 2>&1; then
  for grp in dialout audio video i2c render; do
    getent group "$grp" >/dev/null 2>&1 && usermod -aG "$grp" "$TARGET_USER" || true
  done
fi

# Configure ALSA speaker & mic mixer immediately if sound card is already loaded
/usr/local/bin/oxduck-radxa audio-test --track 0 >/dev/null 2>&1 || true
command -v alsactl >/dev/null 2>&1 && alsactl store >/dev/null 2>&1 || true

# 5. Optional systemd services
cp "$HERE/systemd/oxduck-companion.service" /etc/systemd/system/oxduck-companion.service
systemctl daemon-reload
if [ "$ENABLE_SERVICE" = 1 ]; then
  systemctl enable oxduck-companion.service
  echo "[协同服务] 已设为开机自启：oxduck-companion.service"
fi

if [ "$ENABLE_USB_GADGET" = 1 ] && ! systemctl is-enabled usb-gadget.service >/dev/null 2>&1; then
  install -m 0755 "$HERE/systemd/usb-gadget-up" /usr/local/sbin/oxduck-usb-gadget-up
  cat > /etc/systemd/system/oxduck-usb-gadget.service <<'EOF'
[Unit]
Description=Oxbot Duck USB-C composite gadget (CDC-ACM + CDC-ECM)
DefaultDependencies=no
After=systemd-udevd.service local-fs.target
Before=network-pre.target sysinit.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/oxduck-usb-gadget-up

[Install]
WantedBy=sysinit.target
EOF
  systemctl daemon-reload
  systemctl enable oxduck-usb-gadget.service
  echo "[USB Gadget] 已启用 USB-C 复合网卡/串口服务"
fi

echo ""
echo "=== 安装完成 ==="
echo "请重启开发板使设备树 Overlay 生效：sudo reboot"
echo "重启后运行体检命令：oxduck-radxa doctor"
