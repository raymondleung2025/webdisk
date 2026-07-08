# 路由器 WebDisk 部署环境与方法

更新时间：2026-06-02

## 1. 路由器基本信息

- 管理地址：`<router-ip>`
- SSH 用户：`root`
- SSH 密码：`<router-ssh-password>`
- 系统：`ImmortalWrt 24.10-SNAPSHOT r33079-53c48bbd7e`
- 内核：`5.4.284`
- 架构：`aarch64`
- 设备型号：`Philips-hy3000`
- 目标数据盘：`/mnt/mmcblk0p6`
- 目标文件存储目录：`/mnt/mmcblk0p6/photo`

磁盘状态：

```text
/dev/mmcblk0p6  111.1G  Used 60.2G  Available 45.2G  Mounted on /mnt/mmcblk0p6
overlayfs:/overlay  896.8M  Used 332.9M  Available 563.8M  Mounted on /
```

## 2. 当前部署结果

网盘访问地址：

```text
http://<router-ip>:3000
```

网盘登录密码：

```text
<webdisk-password>
```

当前 Docker 容器：

```text
Name: webdisk
Image: node:20-alpine
Network: host
Restart policy: unless-stopped
Command: node server/index.js
Port: 3000
```

目录规划：

```text
/mnt/mmcblk0p6/webdisk-app      # 网盘应用代码
/mnt/mmcblk0p6/photo            # 用户文件实际存储目录
/mnt/mmcblk0p6/webdisk-data     # 分片、缩略图、分享记录等辅助数据
/mnt/mmcblk0p6/docker-data      # Docker data-root
```

容器挂载：

```text
/mnt/mmcblk0p6/webdisk-app  -> /app:ro
/mnt/mmcblk0p6/photo        -> /storage/files
/mnt/mmcblk0p6/webdisk-data -> /storage/data
```

容器环境变量：

```text
PORT=3000
PASSWORD=<webdisk-password>
FILES_DIR=/storage/files
DATA_DIR=/storage/data
JWT_SECRET=<部署时生成的随机长字符串>
```

## 3. 已做过的关键调整

### 3.1 Docker data-root 迁移

原 Docker 数据曾在系统根分区附近，拉取 Node 镜像后导致根分区满。已将 Docker 数据目录迁移到大容量磁盘：

```sh
uci set dockerd.globals.data_root=/mnt/mmcblk0p6/docker-data/
uci commit dockerd
/etc/init.d/dockerd restart
```

当前 Docker 状态应显示：

```text
Docker Root Dir: /mnt/mmcblk0p6/docker-data
Storage Driver: overlay2
```

注意：不要使用 `/mnt/mmcblk0p6/docker` 作为 Docker data-root，因为该目录内已有 Docker 二进制文件，存在 `containerd` 文件，会与 Docker 运行期需要创建的 `containerd/` 目录冲突。

### 3.2 WebDisk 代码路径改造

原始项目位置：

```text
C:\webdisk
```

部署时没有直接修改原始项目，而是制作了部署副本，并修改 `server/index.js`，让数据路径支持环境变量：

```js
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const FILES = path.resolve(process.env.FILES_DIR || path.join(DATA, "files"));
const CHUNKS = path.resolve(process.env.CHUNKS_DIR || path.join(DATA, "chunks"));
const THUMBS = path.resolve(process.env.THUMBS_DIR || path.join(DATA, "thumbs"));
const SHARE_DIR = path.resolve(process.env.SHARE_DIR || path.join(DATA, "share"));
```

这样 `FILES_DIR=/storage/files` 会让网盘里的用户文件直接落到：

```text
/mnt/mmcblk0p6/photo
```

## 4. 从零复现部署步骤

以下命令假设在 Windows 管理机执行，且可使用 PuTTY 工具 `plink.exe`、`pscp.exe`。

### 4.1 准备部署包

在本机复制项目文件，不带 `.git` 和旧 `data`：

```powershell
New-Item -ItemType Directory -Force work\webdisk-deploy | Out-Null
Copy-Item C:\webdisk\package.json work\webdisk-deploy\package.json
Copy-Item C:\webdisk\server work\webdisk-deploy\server -Recurse
Copy-Item C:\webdisk\web work\webdisk-deploy\web -Recurse
```

修改 `work\webdisk-deploy\server\index.js` 的路径常量，使其支持 `DATA_DIR` 和 `FILES_DIR`，见上文 3.2。

语法检查：

```powershell
node --check work\webdisk-deploy\server\index.js
```

打包：

```powershell
tar -C work\webdisk-deploy -czf work\webdisk-deploy.tar.gz .
```

### 4.2 上传并解包

```powershell
pscp.exe -pw <router-ssh-password> -hostkey "<router-ssh-hostkey>" `
  work\webdisk-deploy.tar.gz root@<router-ip>:/tmp/webdisk-deploy.tar.gz
```

```sh
mkdir -p /mnt/mmcblk0p6/webdisk-app /mnt/mmcblk0p6/photo /mnt/mmcblk0p6/webdisk-data
tar -xzf /tmp/webdisk-deploy.tar.gz -C /mnt/mmcblk0p6/webdisk-app
rm -f /tmp/webdisk-deploy.tar.gz
```

### 4.3 配置 Docker data-root

```sh
/etc/init.d/dockerd stop 2>/dev/null
killall dockerd containerd 2>/dev/null
mkdir -p /mnt/mmcblk0p6/docker-data
uci set dockerd.globals.data_root=/mnt/mmcblk0p6/docker-data/
uci commit dockerd
/etc/init.d/dockerd start
```

确认：

```sh
docker info
```

应看到：

```text
Docker Root Dir: /mnt/mmcblk0p6/docker-data
Storage Driver: overlay2
```

### 4.4 拉取 Node 镜像

```sh
docker pull node:20-alpine
```

### 4.5 启动 WebDisk 容器

生成随机 `JWT_SECRET` 后启动，示例：

```sh
docker rm -f webdisk 2>/dev/null

docker run -d \
  --name webdisk \
  --restart unless-stopped \
  --network host \
  -e PORT=3000 \
  -e PASSWORD=<webdisk-password> \
  -e JWT_SECRET="replace-with-a-long-random-string" \
  -e FILES_DIR=/storage/files \
  -e DATA_DIR=/storage/data \
  -v /mnt/mmcblk0p6/webdisk-app:/app:ro \
  -v /mnt/mmcblk0p6/photo:/storage/files \
  -v /mnt/mmcblk0p6/webdisk-data:/storage/data \
  -w /app \
  node:20-alpine \
  node server/index.js
```

使用 `--network host` 是因为当前 OpenWrt Docker 桥接网络曾出现 `docker0` 相关错误；host 网络可以直接监听路由器 `3000` 端口。

## 5. 验证命令

检查容器：

```sh
docker ps
docker logs webdisk
```

检查监听：

```sh
netstat -ltnp | grep :3000
```

路由器本机测试首页：

```sh
wget -q -O - http://127.0.0.1:3000/ | head
```

Windows 管理机测试端口：

```powershell
Test-NetConnection <router-ip> -Port 3000
```

浏览器访问：

```text
http://<router-ip>:3000
```

## 6. 常用维护命令

查看日志：

```sh
docker logs -f webdisk
```

重启网盘：

```sh
docker restart webdisk
```

停止网盘：

```sh
docker stop webdisk
```

删除容器但保留数据：

```sh
docker rm -f webdisk
```

查看文件存储：

```sh
ls -lah /mnt/mmcblk0p6/photo
```

清理 macOS 自动生成文件：

```sh
find /mnt/mmcblk0p6/photo \( -name '.DS_Store' -o -name '._*' \) -delete
```

## 7. 注意事项

- 当前未安装 `sharp`，图片缩略图能力属于可选项；应用会继续运行，只是缩略图生成能力可能不可用。
- 不建议把 Docker data-root 放回系统根分区，否则拉取镜像容易再次占满 `/overlay`。
- `/mnt/mmcblk0p6/photo` 是用户文件本体目录，删除其中内容会直接删除网盘文件。
- `/mnt/mmcblk0p6/webdisk-data` 是辅助数据目录，包含分片、缩略图、分享记录等。
- 容器使用 `--restart unless-stopped`，Docker 服务启动后会自动拉起 WebDisk。
