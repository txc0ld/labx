"use client";

import { useSyncExternalStore } from "react";
import { getServerWallet, getWallet, subscribe } from "./wallet";

export const useWallet = () => useSyncExternalStore(subscribe, getWallet, getServerWallet);
