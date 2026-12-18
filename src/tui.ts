import { Plugin } from "@opencode/plugin/tui";
import { Contract } from "./rpc.ts";

export default Plugin.define({
  id: "opencode-go-switch-tui",
  setup(context) {
    try {
      const rpc = context.client.rpc(Contract);
      return rpc.events.on("switched", (event) => {
        try {
          context.ui.toast.show({
            title: "Go Switch",
            message: `Now using ${event.data.label} (${event.data.reason})`,
            variant: "info",
          });
        } catch {
          // A failing toast must not break the RPC event listener.
        }
      });
    } catch {
      return undefined;
    }
  },
});
