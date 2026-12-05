# Rakazo

[![GitHub stars](https://img.shields.io/github/stars/elie222/rakazo?labelColor=black&style=for-the-badge&color=2563EB)](https://github.com/elie222/rakazo/stargazers)
[![Discord](https://img.shields.io/badge/Discord-Join%20the%20community-5865F2?labelColor=black&style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/RWwKa2Sn7h)
[![Download on the App Store](https://img.shields.io/badge/App%20Store-Download%20for%20iPhone-black?labelColor=black&style=for-the-badge&logo=apple&logoColor=white)](https://apps.apple.com/app/rakazo/id6801531099)
[![Get Android on Google Play](https://img.shields.io/badge/Google%20Play-Get%20the%20app-black?labelColor=black&style=for-the-badge&logo=googleplay&logoColor=white)](https://play.google.com/store/apps/details?id=com.rakazo.app)

![Rakazo — AI teammates you actually own](./docs/readme-hero.png)

Rakazo là AI agent mã nguồn mở cho các trợ lý chạy liên tục, tự lưu trữ trên máy của bạn. Rakazo có trên web, ứng dụng desktop Electron và di động. Bạn có thể dùng mô hình và nhà cung cấp máy tính của riêng mình, hoặc chạy toàn bộ hệ thống trên máy cục bộ.

Tài liệu này là bản dịch tiếng Việt của [README tiếng Anh](./README.md). Các tài liệu được liên kết hiện chỉ có tiếng Anh. Xem thêm tại [rakazo.com](https://rakazo.com).

## Bắt đầu nhanh (published images)

Cần có Docker Engine, Compose plugin, curl và OpenSSL. Không cần clone mã nguồn hay cài Node. Trên Linux, trình cài đặt tự cài Docker khi chạy với quyền root.

```bash
mkdir -p rakazo && cd rakazo &&
curl -fsSLO https://raw.githubusercontent.com/elie222/rakazo/main/infra/compose/install-images.sh &&
bash install-images.sh
```

Trình cài đặt tải các tệp Compose, tạo `.env` với các secret ngẫu nhiên rồi khởi động Rakazo. Khi chạy lại, tệp `.env` cũ được giữ nguyên.

Mở [http://127.0.0.1:5173](http://127.0.0.1:5173), tạo tài khoản rồi kết nối một mô hình. Máy tính Docker cục bộ được bật sẵn.

Bản cài mới dùng image `latest` (bản phát hành ổn định). Chi tiết về tag xem [hướng dẫn tự lưu trữ](./docs/self-host.md#published-images-no-checkout).

## Chạy trên máy chủ

Trợ lý chạy liên tục khi backend nằm trên máy chủ. Dùng cùng trình cài đặt trên một VPS có 2 vCPU và 4 GB RAM, rồi kết nối từ ứng dụng desktop, di động hoặc trình duyệt.

```bash
bash install-images.sh --prepare-only
# edit .env: SANDBOX_PROVIDER=boat (or e2b / daytona / createos) with its API key, RAKAZO_HOST=your.domain
bash install-images.sh
```

Đặt HTTPS trước cổng 5173 (xem [self-host-production.md](./docs/self-host-production.md#public-single-vm-deployment)). Trong ứng dụng desktop, chọn **Existing instance** rồi nhập địa chỉ `https://`.

## Ngôn ngữ giao diện

Để dùng tiếng Việt trên web hoặc ứng dụng desktop, chọn **Tiếng Việt** trong **Cài đặt (Settings) → Ngôn ngữ (Language)**. Trên ứng dụng di động, chọn trong **Tài khoản (Account) → Ngôn ngữ (Language)**.

## Tài liệu

- [Tự lưu trữ](./docs/self-host.md)
- [Cấu hình](./docs/self-host-configuration.md)
- [Secret](./docs/self-host-secrets.md)
- [Tài khoản và đăng nhập](./docs/self-host-accounts.md)
- [Mô hình](./docs/self-host-models.md)
- [Production](./docs/self-host-production.md)
- [Sao lưu và khôi phục](./docs/self-host-backups.md)
- [Nâng cấp](./docs/self-host-upgrading.md)
- [Xử lý sự cố](./docs/troubleshooting.md)
- [Bắt đầu sử dụng](./docs/getting-started.md)
- [Trợ lý và hội thoại](./docs/bots-and-chats.md)
- [Kết nối ứng dụng](./docs/integrations.md)
- [Tác vụ định kỳ](./docs/routines.md)
- [Phê duyệt](./docs/approvals.md)
- [Máy tính của trợ lý](./docs/computer.md)
- [Bộ nhớ](./docs/memory.md)

Câu hỏi và ý tưởng, mời trao đổi tại [cộng đồng Discord của Rakazo](https://discord.gg/RWwKa2Sn7h).
