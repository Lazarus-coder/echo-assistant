Echo Mac 版
===========

安装前
------
支持搭载 Apple 芯片或 Intel 处理器、运行 macOS 13 或更高版本的 Mac。
请先从 https://nodejs.org 下载 Node.js 22.13 或更高版本，也可通过
brew install node 安装。安装包已包含两种芯片所需的运行依赖，无需通过
npm 下载。升级前请先备份 Echo 文件夹。

安装或升级
----------
1. 在磁盘映像或解压后的文件夹中双击 “Install Echo.command”。
   请保留同一目录下的其他文件。
2. 输入模型接口地址和 API 密钥，或按回车，稍后在浏览器里设置。
   升级会保留已有密钥和访问口令。
3. 安装器会将服务和菜单栏应用设为登录时启动，并在浏览器中打开
   Echo，默认地址为 http://127.0.0.1:8787。

新安装的 Echo 默认仅允许本机连接。如需口令登录，可在浏览器引导中设置。
无人值守安装时，可通过 ECHO_PASSWORD 设置初始口令并启用登录保护。
口令至少需要 6 个字符。已有口令可在 Echo 内或通过 “bin/echo passwd” 修改。

安装器会先检查新文件和已有配置，再替换程序。如服务注册失败，安装器会
尝试恢复原有文件和服务。请保留错误提示中列出的备份目录。如已有配置
损坏，请先修复或从备份恢复，再次安装。

来源与权限
----------
请通过可信来源获取安装包，并查看发行说明中的签名和公证状态。
安装器会验证并保留应用的原始签名。本机测试版本使用临时签名，无法证明
发布者身份。Developer ID 签名可验证开发者身份，Apple 公证则是单独的
检查。若 macOS 拦截安装包且你无法确认来源，请停止安装，获取经过验证的
副本。本机重新编译后可能需要再次授权。

屏幕感知默认关闭。启用时请通过菜单栏应用授予屏幕录制权限。
使用 Apple 设备端模型需要配备兼容的 Apple 芯片、运行 macOS 26 或
更高版本，并已就绪的 Apple 智能模型。

文件与操作
----------
默认目录为 ~/Library/Application Support/Echo，包含 Echo.app、程序、
config.json 和 data/。对话、记忆、图片与日志均以普通文件保存。
data/echo.env 仅当前用户可读写（权限 600）。两个登录任务保存在
~/Library/LaunchAgents/ 下的 com.echo.chat.plist 和 com.echo.menubar.plist。
查看监听地址与服务状态可运行
  "$HOME/Library/Application Support/Echo/bin/echo" status

全新安装跟随系统语言，可在设置中选择英语或简体中文。未保存过语言偏好的
旧资料继续使用简体中文。可用 ECHO_LANGUAGE=zh-CN 或 ECHO_LANGUAGE=en
指定终端语言。如需临时试装且不注册服务或打开浏览器，可运行
  ./Install\ Echo.command --target "/路径/空文件夹" --no-launchd --no-open

卸载
----
默认安装可双击 “Uninstall Echo.command”。确认后会停止两个服务并删除
应用和全部数据，包括对话和记忆。请先备份需要保留的内容。自定义安装时，
请在终端将 ECHO_HOME 设为安装目录后再运行卸载脚本。

English instructions are in README.en.txt
https://github.com/Lazarus-coder/echo-assistant
