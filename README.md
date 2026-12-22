# VPS Log

Xem và lưu log các dịch vụ PM2 trên VPS bằng điện thoại Android.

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

Repo đang để riêng tư nên `git clone` sẽ hỏi tài khoản; mật khẩu là Personal Access Token của GitHub.

Nếu IP trong mã không phải IP công khai: `PUBLIC_HOST=1.2.3.4 npm run pair`.
Nhà cung cấp VPS có tường lửa riêng thì mở thêm cổng TCP 8787.

## 2. Cài app

1. Trên điện thoại, mở mục **Releases** của repo (đăng nhập GitHub), tải `VpsLog.apk` và cài.
2. Mở app, dán mã kết nối.
3. Cho phép thông báo. Vào **Cài đặt → Cho phép chạy nền**.

## Lưu ý

- Ai có mã kết nối thì xem được log và khởi động lại được dịch vụ. Đổi mã: xoá `server/data/token`, `pm2 restart vps-log`, `npm run pair`.
- VPS giữ tạm 20.000 dòng gần nhất; điện thoại mất mạng rồi kết nối lại sẽ nhận bù phần còn trong đó. App lưu tối đa 100.000 dòng.
- Log in ra lúc `vps-log` không chạy sẽ không có trong app.
- Một dòng được coi là lỗi khi chứa: error, exception, traceback, fatal, critical, unhandled, lỗi.
