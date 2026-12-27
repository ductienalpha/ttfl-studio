# Deploy ttfl-selfhost lên VPS (không cần bật máy)

Web gốc chạy đúng kiểu này: **Flask backend + runner Chromium + solver nằm trên một máy chủ (VPS)**, phía trước là Cloudflare tunnel. Máy người dùng chỉ mở trình duyệt, không tải gì, không bật gì.

Bản self-host này gồm 1 container duy nhất: Node server (`server.mjs`) + runner (`runner.mjs`) + Chromium + Xvfb. SQLite nằm trong volume `ttfl-data`.

## 1. VPS tối thiểu

| Nhà cung cấp | Gói | Giá | Ghi chú |
|---|---|---|---|
| Oracle Cloud Free Tier | ARM Ampere A1 4 OCPU / 24 GB | free | cần thẻ để verify, hay bị reclaim nếu idle |
| Hetzner | CX22 (2 vCPU / 4 GB) | ~€4/tháng | ổn định nhất, EU |
| DigitalOcean / Vultr | 2 GB droplet | ~$6–12/tháng | có datacenter Singapore |
| Bizfly / Vietnix / FPT | 2 vCPU / 2–4 GB | ~100–200k/tháng | VN, nhưng IP VN có thể bị site nguồn chặn |

Cần: Ubuntu 22.04/24.04, 2 GB RAM tối thiểu (Chromium ~500–900 MB), 10 GB disk, root hoặc sudo.

## 2. Cài Docker

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
# logout/login lại
```

## 3. Đưa code lên VPS

Chọn 1 trong 2 cách:

**Cách A — copy trực tiếp từ Windows:**
```powershell
scp -r D:\Projects\tiktok\ttfl-selfhost root@IP-VPS:/opt/ttfl-selfhost
```
(loại `node_modules`, `data` khỏi bản copy nếu muốn nhanh — Dockerfile tự `npm install`.)

**Cách B — push lên GitHub rồi clone trên VPS:**
```bash
git clone https://github.com/ductienalpha/<repo>.git
```

## 4. Build + chạy

```bash
cd /opt/ttfl-selfhost
docker compose up -d --build
docker compose logs -f --tail=50
```

Kiểm tra:
```bash
curl http://127.0.0.1:8787/healthz
# {"ok":true,"service":"ttfl-selfhost","time":...}
```

Mở `http://IP-VPS:8787/` là thấy giao diện, đã bỏ login và bỏ vượt link.

> Nhớ mở port 8787 trên firewall của nhà cung cấp (Security List / UFW) nếu truy cập trực tiếp bằng IP.

## 5. Gắn tên miền + HTTPS (khuyến nghị)

Dùng Cloudflare Tunnel (cùng cách web gốc):

```bash
# trên VPS
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared
chmod +x /usr/local/bin/cloudflared
cloudflared service install <TUNNEL_TOKEN>
# cấu hình Public Hostname: studio.tenmien.com -> http://localhost:8787
```

Hoặc Caddy/Nginx + certbot trỏ về `127.0.0.1:8787`.

## 6. Trỏ Vercel frontend sang VPS

Trong `ttfl-vercel` (project Vercel `ttfl-studio`), đặt biến môi trường:

```
TTFL_ORIGIN=https://studio.tenmien.com
```

Rồi redeploy (hoặc sửa default trong `lib/proxy.js` nếu muốn khỏi env). Từ đây:

- Người dùng mở `https://ttfl-studio.vercel.app/` — không login, không vượt link.
- Request buff đi Vercel proxy → VPS → SQLite → runner Chromium → 4 web nguồn.
- Mày tắt máy cá nhân, VPS vẫn chạy 24/7.

## 7. Cập nhật / vận hành

```bash
docker compose pull      # nếu dùng image
docker compose up -d --build   # rebuild sau khi sửa code
docker compose logs -f ttfl
docker compose restart ttfl
```

- Data (DB, cooldowns, runner.json): volume `ttfl-data` → `docker volume inspect ttfl-selfhost_ttfl-data`.
- Backup: `docker cp ttfl-selfhost:/app/data ./data-backup`.
- Restart runner từ xa: `POST /api/runner/restart` (admin).

## 8. Kiểm tra buff thật

```bash
curl -s -X POST http://127.0.0.1:8787/api/buff/request \
  -H 'Content-Type: application/json' \
  -d '{"kind":"followers","value":"@ductien01_","units":1}'
```
Cookie auto-login được cấp ở response `/api/auth/me`; dùng trình duyệt mở thẳng web rồi bấm Buff là tiện nhất. Runner sẽ tự chọn nguồn còn lượt (TikFollowers → TikFames → LeoFame → FameViso) và ghi log vào tab Nhật ký.
