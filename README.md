# ttfl Studio — bản bỏ login, bỏ vượt link (Vercel)

Bảng điều khiển buff TikTok (clone giao diện ttfl Studio) host trên Vercel.
Không có màn hình đăng nhập, không có bước "vượt link" — mở là vào thẳng bảng điều khiển và gửi buff.

## Cấu trúc

```
public/index.html          giao diện gốc: đã gỡ #auth-screen, #gate-screen, nút "Vượt link"
public/static/fonts.css    font Be Vietnam Pro
public/static/fonts/*.woff2
lib/proxy.js               proxy: handshake bot, acc ẩn danh, auto gate, forward
api/proxy.js               một serverless function duy nhất (Vercel Hobby giới hạn 12 function/deploy)
vercel.json                rewrites mọi /api/<route> -> /api/proxy?__path=/api/<route>
package.json
```

## Cách chạy

Mọi request của trình duyệt tới `/api/...` được `vercel.json` rewrite vào một function duy nhất `api/proxy.js` (kèm `__path` để proxy biết route gốc). Một function thay vì 31 file vì gói Hobby chỉ cho tối đa 12 serverless function mỗi deployment. Function này:

1. **Bot handshake** — tự gọi `/api/bot/challenge`, giải PoW FNV-1a, `/api/bot/verify` lấy cookie phiên `ttfl_session` (backend đòi bước này, thiếu là `403 bot_required`).
2. **Tài khoản ẩn danh dùng chung** — đăng nhập account mặc định (`ufatfymg`, ghi đè bằng env `TTFL_USER` / `TTFL_PASS`), lưu username/password/cookie trong cookie `ttflx` (HttpOnly, 7 ngày) trên domain Vercel. Nếu account mặc định không đăng nhập được thì mới tự đăng ký account random. Không cần login.
3. **Vượt link tự động** — khi `buff_left` không đủ cho request buff, server tự chạy `/api/gate/start` → nhận short link YeuMoney → GET trang short link, lấy `DATA_SEN` + `userlink`, POST `/quangly/load_nv_nhanh.php` để lấy link đích `/?gate=<token>` → `GET /?gate=<token>` → `/api/gate/verify` để nạp thêm lượt. Transaction buff được chuyển tiếp ngay sau đó.
4. **Tự phục hồi** — gặp `401` hoặc `403 bot_required` thì handshake lại, đăng nhập lại (hoặc tạo acc mới) rồi gửi lại request một lần.

Các thay đổi phía frontend so với bản gốc:

- Xoá màn hình đăng nhập (`#auth-screen`) và màn hình vượt link (`#gate-screen`).
- `boot()` gọi `/api/auth/me` → proxy tự cấp phiên → mở thẳng `#app-shell`.
- Bỏ kiểm tra `GATE.buff_left` trước khi gửi buff; `units` vẫn giới hạn 1–50, không còn bị khoá theo lượt còn lại.
- Bỏ bước PoW phía trình duyệt (proxy làm rồi).

## Triển khai

1. Import repo này vào Vercel (Add New → Project → chọn repo). Không cần build command, không cần framework — để mặc định.
2. Tuỳ chọn: đặt biến môi trường `TTFL_ORIGIN` nếu backend gốc đổi URL (mặc định là tunnel trong code). Tunnel `trycloudflare.com` có thể chết bất cứ lúc nào — lúc đó chỉ cần sửa biến này trên Vercel rồi redeploy, không cần sửa code.
3. Xong. Mở domain Vercel là thấy bảng điều khiển.

Chạy local: `npx vercel dev`.

## Giới hạn đã biết

- Backend gốc là của bên thứ ba; repo này chỉ là proxy + giao diện, không chứa logic buff.
- Backend khoá 24h nếu vượt link quá nhanh/quá nhiều (tham khảo `ttfl_api_map.md`: nhịp 1s dính ở lượt 3, nhịp 60s dính ở lượt 5). Proxy cap **4 lượt nạp/ngày/acc ẩn danh** và tối đa **2 lượt trong một request** (`SAFE_MAX_PASSES_PER_DAY`, `TOPUP_MAX_ATTEMPTS` trong `lib/proxy.js`).
- Mọi trình duyệt dùng chung account mặc định (do origin rate-limit đăng ký tạo acc mới); xoá cookie `ttflx` chỉ làm mới phiên, vẫn vào cùng account. Muốn mỗi người một account thì đặt `TTFL_USER` / `TTFL_PASS` khác nhau hoặc bỏ mặc định trong `lib/proxy.js`.
- Các endpoint admin (targets/videos/người dùng) vẫn trả 403 vì acc ẩn danh là role `user`. Buff theo username/link video thì chạy bình thường.
