// magpie-12zx: 12ZX 公益站 provider with native Magpie check-in.
import { create12zxPlugin } from "./src/12zx.mjs";

export const Zx12Plugin = async (input, options) => create12zxPlugin({ client: input?.client, options, magpieOption: input?.magpie?.option });
export const _internal = { create12zxPlugin };
