#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Rede Newo - instalador para Oracle Cloud (regiao Sao Paulo)
# Testado para Ubuntu 24.04 (arm64) na forma VM.Standard.A1.Flex.
#
# Uso (dentro da VM, como usuario 'ubuntu'):
#   curl -fsSL https://raw.githubusercontent.com/r6dekkerdev/jarmc-r6dekkerdev/main/deploy/oracle-setup.sh -o setup.sh
#   bash setup.sh
# ---------------------------------------------------------------------------
set -euo pipefail

REPO="https://github.com/r6dekkerdev/jarmc-r6dekkerdev.git"
DIR="$HOME/minecraft"
MEM="6G"
PORT=25565
MCVER="1.21.9"

say() { echo -e "\n==> $*"; }

say "Instalando Java 21, git e curl"
sudo apt-get update -y
sudo apt-get install -y openjdk-21-jre-headless curl git

say "Copiando os arquivos do servidor (plugins, configs, ops)"
rm -rf "$DIR"
mkdir -p "$DIR"
git clone --depth 1 "$REPO" "$DIR/repo"
mkdir -p "$DIR/server"
cp -a "$DIR/repo/server/." "$DIR/server/"
rm -rf "$DIR/server/.runtime" "$DIR/server/world" "$DIR/server/world_nether" "$DIR/server/world_the_end" || true

say "Baixando Paper $MCVER"
URL=$(python3 - "$MCVER" <<'PY'
import json, sys, urllib.request
ver = sys.argv[1]
d = json.load(urllib.request.urlopen(f"https://fill.papermc.io/v3/projects/paper/versions/{ver}/builds"))
b = d[0]
print(b["downloads"]["server:default"]["url"])
PY
)
echo "    $URL"
curl -fL "$URL" -o "$DIR/server/server.jar"

say "Aceitando o EULA"
echo "eula=true" > "$DIR/server/eula.txt"

say "Liberando a porta $PORT no firewall da VM"
sudo iptables -I INPUT 1 -p tcp --dport "$PORT" -j ACCEPT || true
if command -v netfilter-persistent >/dev/null 2>&1; then sudo netfilter-persistent save || true; fi
if command -v ufw >/dev/null 2>&1 && sudo ufw status 2>/dev/null | grep -q "Status: active"; then
  sudo ufw allow "$PORT"/tcp || true
fi

say "Criando o servico systemd (inicia sozinho e reinicia se cair)"
sudo tee /etc/systemd/system/minecraft.service >/dev/null <<EOF
[Unit]
Description=Rede Newo Minecraft (Paper $MCVER)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$DIR/server
ExecStart=/usr/bin/java -Xms$MEM -Xmx$MEM \\
  -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 \\
  -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch \\
  -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M \\
  -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4 \\
  -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90 \\
  -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 \\
  -XX:+PerfDisableSharedMem -XX:MaxTenuringThreshold=1 \\
  -Dusing.aikars.flags=https://mcflags.emc.gs -Daikars.new.flags=true \\
  -jar server.jar nogui
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable minecraft >/dev/null 2>&1 || true
sudo systemctl restart minecraft

IP=$(curl -s --max-time 5 https://ifconfig.me || echo "<SEU-IP-PUBLICO>")
say "PRONTO"
echo "    Endereco no Minecraft:  $IP:$PORT"
echo ""
echo "    Ver o log:   sudo journalctl -u minecraft -f"
echo "    Reiniciar:   sudo systemctl restart minecraft"
echo "    Parar:       sudo systemctl stop minecraft"
echo ""
echo "    ATENCAO: abra a porta $PORT no painel da Oracle tambem:"
echo "    Networking > VCN > Security Lists > Default Security List > Add Ingress Rule"
echo "    (Source 0.0.0.0/0, TCP, porta $PORT). Sem isso ninguem conecta."
