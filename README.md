# VPS Log

Xem và lưu log trên VPS bằng điện thoại Android: PM2, dịch vụ hệ thống (systemd), Docker và nginx.
Chương trình chạy trong `screen`/`tmux` không ghi log ra đâu nên không đọc được. Nút khởi động lại chỉ dùng cho PM2.

## 1. Cài trên VPS (làm 1 lần)

Cần Node.js, PM2 và openssl. Chạy bằng đúng user đang chạy các bot.

```bash
git clone https://github.com/Rubysand99/Vps-log.git
cd Vps-log/server
npm install
pm2 start agent.js --name vps-log
pm2 save
sudo ufw allow 8787/tcp   # nếu VPS có bật tường lửa
npm run pair              # hiện mã kết nối
```

Nếu IP trong mã không phải IP công khai: `PUBLIC_HOST=1.2.3.4 npm run pair`.
Nhà cung cấp VPS có tường lửa riêng thì mở thêm cổng TCP 8787.

## 2. Cài app

1. Trên điện thoại, mở mục **Releases** của repo, tải `VpsLog.apk` và cài.
2. Mở app, dán mã kết nối.
3. Cho phép thông báo. Vào **Cài đặt → Cho phép chạy nền**.

## Lưu ý

- Ai có mã kết nối thì xem được log và khởi động lại được dịch vụ. Đổi mã: xoá `server/data/token`, `pm2 restart vps-log`, `npm run pair`.
- VPS lưu log trong `server/data/store` (tối đa 1000 MB, đổi bằng `MAX_STORE_MB`); app lưu không giới hạn.
- `vps-log` đọc file log của PM2 nên khi nó tạm tắt rồi chạy lại vẫn lấy đủ (giờ ghi là giờ đọc được). Log bị `pm2 flush` hoặc logrotate trong lúc đó thì mất.
- **Tiết kiệm pin** (bật sẵn): khi tắt màn hình, app chỉ lấy log khoảng 5 phút một lần, nên thông báo lỗi đến trễ. Máy ngủ sâu có thể trễ hơn (khoảng 10 phút hoặc hơn).
- Xuất file: **Cài đặt → Xuất ra file** (theo bộ lọc đang chọn).

## Cập nhật

Cập nhật bằng tay trong thư mục `Vps-log`: `git pull && cd server && npm install && pm2 restart vps-log`.

Tự cập nhật mặc định **tắt** (ai chiếm được GitHub sẽ chiếm được VPS). Muốn bật (kiểm tra mỗi 5 phút): `AUTO_UPDATE=1 pm2 restart vps-log --update-env`.

App điện thoại không tự cập nhật, tải APK mới ở mục Releases.

- Một dòng được coi là lỗi khi chứa: error, exception, traceback, fatal, critical, unhandled, lỗi.
