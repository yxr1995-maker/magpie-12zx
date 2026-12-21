// magpie-12zx: 12ZX 公益站 provider with native Magpie check-in.
import { create12zxPlugin } from "./src/12zx.mjs";

export const Zx12Plugin = async () => create12zxPlugin();
export const _internal = { create12zxPlugin };
