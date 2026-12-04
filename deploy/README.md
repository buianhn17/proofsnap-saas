# Deploy LensProof lên VPS

Mẫu Nginx phục vụ frontend và API trên cùng tên miền HTTPS. Đổi `lensproof.example.com`, thư mục `/srv/lensproof` và đường dẫn chứng chỉ theo VPS. Dùng Node.js 22.13+ hoặc 24, PostgreSQL với pgvector, Redis và Nginx có hỗ trợ TLS.

1. Sao lưu PostgreSQL trước khi nâng cấp. Giữ nguyên `ENCRYPTION_KEY` và `JWT_SECRET` của hệ thống đang chạy. Khóa mã hóa hiện tại dùng để đọc token Google Drive đã lưu.
2. Tạo `BE/.env` theo `BE/.env.example`. Đặt `NODE_ENV=production`, `HOST=127.0.0.1`, `CLIENT_URL=https://lensproof.example.com`, `GOOGLE_REDIRECT_URI=https://lensproof.example.com/api/auth/google/callback`, `DATABASE_URL` và `REDIS_URL`. Thêm callback HTTPS vào cấu hình Google OAuth. Đặt `TRUST_PROXY=1` nếu Nginx là proxy duy nhất trước Node. Chỉ cho phép Nginx truy cập cổng API và giữ PostgreSQL, Redis trong mạng riêng.
3. Chạy `npm ci --include=dev` trong `BE` nếu cần cài model bằng `npm run setup:face-models`, sau đó chạy `npm prune --omit=dev`. Nếu model đã có, chạy thẳng `npm ci --omit=dev`. Chạy `npm start` qua trình quản lý dịch vụ của VPS. Backend tự áp dụng migration trước khi nhận request.
4. Trong `FE`, cấu hình `VITE_API_BASE_URL=https://lensproof.example.com`. Chạy `npm ci`, `npm run setup:culling-models` nếu chưa có model, rồi `npm run build`. Nginx chỉ phục vụ thư mục `FE/dist`. Đặt repository, `BE/.env`, file ZIP mã nguồn và bản sao database ngoài thư mục public. Với model đã tải từ trước, dùng `chmod 644 dist/models/det_10g.onnx` và cấp cho Nginx quyền đi qua các thư mục dẫn tới tệp. Nếu dùng Google Picker, giới hạn API key theo tên miền production.
5. Cài mẫu [Nginx](nginx.conf.example) sau khi có chứng chỉ TLS. Chạy `nginx -t` trước khi reload. ZIP hậu kỳ ghi file tạm lên ổ đĩa, tối đa một lượt mỗi backend. Nếu thư mục tạm mặc định nằm trên tmpfs hoặc không đủ chỗ, tạo thư mục đĩa riêng với quyền 0700 cho tài khoản dịch vụ và đặt `ZIP_UPLOAD_TMP_DIR`. CSP đầy đủ ở chế độ Report-Only để kiểm tra Picker, CDN, worker và WASM trước khi áp dụng bắt buộc. Giữ các header COOP và COEP cho URL culling và worker tương ứng. Mẫu bật gzip và cache dài cho asset có tên băm. Giữ định dạng log của mẫu để URL, query OAuth và link mời không xuất hiện trong access log. Nếu trước đó đã dùng log mặc định, hạn chế quyền đọc log cũ và thu hồi link mời/editor còn hiệu lực nếu log đã được chia sẻ.

Kiểm tra sau khi lên VPS:

- Mở `/api/health` qua HTTPS và kiểm tra `{"status":"ok"}`, đăng nhập Google và kiểm tra trạng thái kết nối Drive. Kiểm tra `/.env`, `/.git/config`, `/api-docs/` và `/dev/culling-test` đều trả `404`. Kiểm tra model tại `/models/det_10g.onnx` trả `200` nếu đã cài.
- Mở trực tiếp URL trang culling, kiểm tra các header isolation bằng DevTools, cull một album thử và tải lại giữa chừng để kiểm tra Giữ/Loại.
- Upload vài cặp ảnh thử lên Drive thật rồi kiểm tra link khách, tải ảnh và ZIP. Chạy Face Search nếu album thử có đồng ý sử dụng.
