// Shared by historical standalone prototypes. Never drift onto the ERP port
// when another project is already listening on a default Vite port.
export function reserveReviewPort() {
  return {
    name: "erp-reserve-complete-review-port",
    configResolved(config) {
      if (config.command !== "serve") return;
      if ([config.server, config.preview].some(options => Number(options?.port) === 4174)) {
        throw Object.assign(new Error("4174 仅供完整 ERP 预览使用。请从 ERP 根目录运行 npm run review:dev。"), {
          code: "ERP_COMPLETE_REVIEW_PORT_RESERVED",
        });
      }
      config.server.strictPort = true;
      config.preview.strictPort = true;
    },
  };
}
