# 袋袋赢 ERP

## 本地查看

统一从仓库根目录启动完整 ERP，电脑和手机使用同一入口。首次准备或依赖变化时，分别安装根目录和完整评审应用的依赖。

```bash
npm ci
npm ci --prefix docs/prototypes/raw-material-roll-inventory-review
npm run review:dev
```

在同一个工作区的另一个终端运行 `npm run review:check`。通过后打开 [本地完整 ERP](http://127.0.0.1:4174/)。页面右上角标明「本地修改稿 · 未部署」及来源提交。手机界面按真实手机设备和宽度选择，缩窄电脑窗口仍然显示电脑版。

- `npm run dev` 和 `npm run preview` 都启动上述同一套前后端。端口占用时先核对原任务，不能沿用其他目录的预览。
- 旧根工作台仅供内部调试。测试站和评审站使用完整 ERP，正式站保持真实账号登录，按已批准的业务范围开放。
- 普通 `npm run build` 默认检查完整评审产物，不能把本地打包文件当成已部署版本。请按[版本与发布规则](docs/development/controlled-release-governance.zh-CN.md)交接给【部署-更新】。

## Project Notes

- Current project state: `PROJECT_STATUS.md`
- Prioritized backlog: `ROADMAP.md`
- Product and technical decisions: `DECISIONS.md`
- Migrated legacy conversation archive: `docs/conversation/README.md`
- Current product requirements: `docs/product/requirements.md`
- Chinese product fact sheet: `docs/product/requirements.zh-CN.md`
- Visual QA evidence: `design-qa.md`, `audit/`, `screenshots/`

## Source

Migrated on 2026-06-25 from:

`/Users/xu/Documents/Codex/2026-06-25/product-design-plugin-product-design-openai/work/erp-production-prototype`

The migration intentionally excludes generated dependencies, build output, and old local npm cache settings.

The old Codex conversation `设计中小工厂ERP系统` has also been copied into project documentation under `docs/conversation/`. Use `docs/product/requirements.zh-CN.md` as the main Chinese product fact sheet and `docs/product/requirements.md` as the implementation-facing English brief.
