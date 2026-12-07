// The contract, asked of the kernel. Each chapter gets a store of its own, in memory.

import { contract } from "../../contract";
import { asModel, Kernel } from "./kernel";

contract({ name: "kernel", oracle: false, open: async () => asModel(Kernel.open()) });
