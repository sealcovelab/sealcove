# Escrow v2 (retired) source

The source of the escrow `0x7018bD7065b7aca10eeCbef1d09e119EdD3DC36b`, created in block 137736816, which v2.1 replaced on 2026-12-15 (it is retired and empty; its bytecode stays on chain). It is a standalone Foundry project (the maintainers' tag `escrow-v2-live`), kept apart from `../src`, which is escrow **v2.1** (live, unaudited). Both are unaudited.

Why it is here: so anyone can check that the bytecode on chain is this source.

```sh
cd contracts/v2-live
forge build                               # solc 0.8.28, optimizer 10000 runs, cancun (foundry.toml)
cd ../..
bun scripts/verify-deployment.ts --artifact contracts/v2-live/out/SealCoveEscrow.sol/SealCoveEscrow.json
```

The script masks the immutable slots (usdg, owner, arbiter, set by the constructor) and prints `MATCH` or `MISMATCH` for the runtime bytecode. Expect `MATCH` here. The same script prints one failing check against v2, `owner != arbiter`: v2 was deployed with one wallet as owner and arbiter, which v2.1 forbids.

Differences between v2 and v2.1: `docs/protocol.md` section 3.
