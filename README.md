# 私人轻量级 Web 网盘

一个零依赖 Node.js + 原生 H5 的私人网盘第一版，实现固定密码登录、分片上传、断点续传、Range 下载/视频播放、文件管理、分享链接和移动端适配。

缩略图生成使用可选依赖 `sharp`。不安装依赖也能直接运行；安装 `sharp` 后，图片上传合并时会自动生成 `data/thumbs/*.webp`。

## 启动

```bash
npm start
```

默认端口：`3000`

默认密码：`change-me`

公网部署前请务必通过环境变量改成自己的密码。

建议生产环境设置：

```bash
PASSWORD=你的密码
JWT_SECRET=一段长随机字符串
PORT=3000
node server/index.js
```

可选数据目录环境变量：

```bash
DATA_DIR=/storage/data
FILES_DIR=/storage/files
CHUNKS_DIR=/storage/data/chunks
THUMBS_DIR=/storage/data/thumbs
TEMP_DIR=/storage/data/temp
SHARE_DIR=/storage/data/share
```

可选安装缩略图能力：

```bash
npm install
```

## 目录

```text
server/      后端服务
web/         前端页面
data/files   文件存储
data/chunks  上传分片
data/thumbs  缩略图预留目录
data/share   分享记录
```

## Nginx 参考

```nginx
client_max_body_size 10000M;
proxy_request_buffering off;
proxy_buffering off;
```
