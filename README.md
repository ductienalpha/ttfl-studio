# ttfl Studio — bản bỏ login, bỏ vượt link (Vercel)

Bảng điều khiển buff TikTok (clone giao diện ttfl Studio) host trên Vercel.
Không có màn hình đăng nhập, không có bước "vượt link" — mở là vào thẳng bảng điều khiển và gửi buff.

## Cấu trúc

```
public/index.html          giao diện gốc: đã gỡ #auth-screen, #gate-screen, nút "Vượt link"
public/static/fonts.css    font Be Vietnam Pro
public/static/fonts/*.woff2
api/[...path].js           serverless function: proxy toàn bộ /api/* sang backend gốc
vercel.json
package.json
```

## Cách chạy

Mọi request của trình duyệt tới `/api/...` đi qua `api/[...path].js`. Function này:

1. **Bot handshake** — tự gọi `/api/bot/challenge`, giải PoW FNV-1a, `/api/bot/verify` lấy cookie phiên `ttfl_session` (backend đòi bước này, thiếu là `403 bot_required`).
2. **Tài khoản ẩn danh** — tự đăng ký + đăng nhập một account random (`uXXXXXXX`), lưu username/password/cookie trong cookie `ttflx` (HttpOnly, 7 ngày) trên domain Vercel. Không cần login.
3. **Vượt link tự động** — khi `buff_left` không đủ cho request buff, server tự chạy `/api/gate/start` → `GET /?gate=<token>` → `/api/gate/verify` để nạp thêm lượt. Transaction buff được chuyển tiếp ngay sau đó.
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
- Backend khoá 24h nếu vượt link quá nhanh/quá nhiều (tham khảo `ttfl_api_map.md`: nhịp 1s dính ở lượt 3, nhịp 60s dính ở lượt 5). Proxy cap **4 lượt nạp/ngày/acc ẩn danh** và tối đa **2 lượt trong một request** (`SAFE_MAX_PASSES_PER_DAY`, `TOPUP_MAX_ATTEMPTS` trong `api/[...path].js`).
- Mỗi trình duyệt (mỗi cookie `ttflx`) là một acc ẩn danh riêng; xoá cookie = acc mới.
- Các endpoint admin (targets/videos/người dùng) vẫn trả 403 vì acc ẩn danh là role `user`. Buff theo username/link video thì chạy bình thường.
