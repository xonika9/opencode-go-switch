import { Plugin } from "@opencode/plugin/tui";
import { Contract } from "./rpc.ts";
import { formatSwitchNotice } from "./status.ts";

export default Plugin.define({
  id: "opencode-go-switch-tui",
  setup(context) {
    try {
      const rpc = context.client.rpc(Contract);
      return rpc.events.on("switched", (event) => {
        try {
          context.ui.toast.show({
            title: "Go Switch",
            message: formatSwitchNotice(String(event.data.label), String(event.data.reason)),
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
