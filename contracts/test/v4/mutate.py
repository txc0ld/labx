#!/usr/bin/env python3
"""Breaks LabxRaffleV4 one small way at a time and checks that its tests notice.

    python3 contracts/test/v4/mutate.py [jobs]

Each mutant gets its own copy of the project, so the checkout is never touched. The copies use the compiler's older
pipeline, which builds ten times faster and behaves the same. Exits 1 if any mutant survives.
"""
import concurrent.futures
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
SOURCE = "src/LabxRaffleV4.sol"

# (what breaks, the code, its replacement)
MUTANTS = [
    ("listing works while paused", "        if (paused) revert IsPaused();\n        if (operator != seller)", "        if (operator != seller)"),
    ("a third party can list", "if (operator != seller) revert OnlySellerCanList();", ""),
    ("an expired permit works", "if (block.timestamp > expiresAt) revert PermitExpired();", ""),
    ("any signature works", "if (ECDSA.recover(digest, signature) != verifier) revert BadPermit();", "ECDSA.recover(digest, signature);"),
    ("a held NFT can be listed twice", "heldBy[nft][tokenId] != 0 || IERC721(nft)", "IERC721(nft)"),
    ("an NFT need not have arrived", " || IERC721(nft).ownerOf(tokenId) != address(this)) revert NftNotReceived", ") revert NftNotReceived"),
    ("an unreachable minimum is accepted", " || listing.minEntrants > supply", ""),
    ("a zero minimum is accepted", "listing.minEntrants == 0 || ", ""),
    ("an end date in the past is accepted", "listing.endsAt <= block.timestamp || ", ""),
    ("an end date beyond 180 days is accepted", " || listing.endsAt > latest", ""),
    ("six packages are accepted", "inputs.length > MAX_PACKAGES", "inputs.length > MAX_PACKAGES + 1"),
    ("a free package is accepted", "input.price == 0 || ", ""),
    ("a stranger can end a raffle", "msg.sender != r.seller || !r.openEnded", "!r.openEnded"),
    ("a dated raffle can be ended early", "!r.openEnded || ", ""),
    ("a raffle can be ended below its minimum", "if (r.entrants < r.minEntrants) revert MinimumNotMet();\n        r.endsAt", "r.endsAt"),
    ("buying works while paused", "        if (paused) revert IsPaused();\n        Raffle storage r = _raffles[id];\n        if (r.phase != Phase.Open || block.timestamp >= r.endsAt) revert NotOnSale();", "        Raffle storage r = _raffles[id];\n        if (r.phase != Phase.Open || block.timestamp >= r.endsAt) revert NotOnSale();"),
    ("buying works after the end", "if (r.phase != Phase.Open || block.timestamp >= r.endsAt) revert NotOnSale();", "if (r.phase != Phase.Open) revert NotOnSale();"),
    ("buying works at the exact end", "block.timestamp >= r.endsAt) revert NotOnSale();", "block.timestamp > r.endsAt) revert NotOnSale();"),
    ("the seller can enter", "if (msg.sender == r.seller) revert SellerCannotEnter();", ""),
    ("buying nothing is accepted", "quantity == 0 || ", ""),
    ("repeat buyers count twice", "if (entrant.paid == 0) r.entrants += 1;", "r.entrants += 1;"),
    ("selling out does not end the raffle", "            r.endsAt = uint40(block.timestamp);\n            emit Ended(id);\n        }\n        usdc", "            emit Ended(id);\n        }\n        usdc"),
    ("a draw can start early", "if (r.phase != Phase.Open || block.timestamp < r.endsAt) revert NotEnded();", "if (r.phase != Phase.Open) revert NotEnded();"),
    ("a draw can start below the minimum", "if (r.entrants < r.minEntrants) revert MinimumNotMet();\n        r.phase = Phase.Drawing;", "r.phase = Phase.Drawing;"),
    ("a draw can be repeated", "        r.phase = Phase.Drawing;\n", ""),
    ("anyone can supply the random number", "if (msg.sender != address(coordinator)) revert NotCoordinator();", ""),
    ("a late result counts", " || block.timestamp >= r.requestedAt + RECOVERY_DELAY) return;", ") return;"),
    ("a result can be replaced", "if (r.phase != Phase.Drawing || block.timestamp >= r.requestedAt", "if (block.timestamp >= r.requestedAt"),
    ("the wrong entry wins", "if (list[middle].entriesEnd > entry) high", "if (list[middle].entriesEnd >= entry) high"),
    ("the seller is paid without delivery", "if (!_sendNft(r, r.winner)) {", "_sendNft(r, r.winner);\n        if (false) {"),
    ("a stuck prize is refunded too early", "if (block.timestamp < r.drawnAt + RECOVERY_DELAY || gasBefore", "if (gasBefore"),
    ("a starved delivery becomes a refund", " || gasBefore < GAS_TO_DELIVER) revert", ") revert"),
    ("a delivery is not checked", "if (IERC721(nft).ownerOf(tokenId) != to) revert NftNotDelivered();", ""),
    ("anyone can take a prize", "if (msg.sender != address(this)) revert OnlySelf();", ""),
    ("the fee uses today's rate", "r.sales) * r.feeBps / 10_000", "r.sales) * feeBps / 10_000"),
    ("LABx is not paid", "        _pay(treasury, fee);\n", ""),
    ("a raffle can be cancelled while a result is due", "if (r.phase == Phase.Drawing) return block.timestamp >= r.requestedAt + RECOVERY_DELAY;", "if (r.phase == Phase.Drawing) return true;"),
    ("a drawn raffle can be cancelled", "if (r.phase != Phase.Open) return false;", "if (r.phase == Phase.None || r.phase >= Phase.Settled) return false;"),
    ("anyone can cancel a running raffle", "msg.sender == owner() || block.timestamp >= r.endsAt + RECOVERY_DELAY", "true"),
    ("an undrawn raffle can be stuck", " || block.timestamp >= r.endsAt + RECOVERY_DELAY) return true;", ") return true;"),
    ("the seller can cancel after the minimum", "return r.entrants < r.minEntrants && (msg.sender", "return (msg.sender"),
    ("a refund can be repeated", "            entrant.paid = 0;\n", ""),
    ("a running raffle can be refunded", "if (_raffles[id].phase != Phase.Cancelled) revert NotCancelled();", ""),
    ("an NFT is forgotten after a failed return", "        } catch {\n            return false;", "        } catch {\n            delete heldBy[r.nft][r.tokenId];\n            return false;"),
    ("a withdrawal can be repeated", "        owed[msg.sender] = 0;\n", ""),
    ("a refused payment is lost", "        owed[to] += amount;\n", ""),
    ("the owner can take a prize", "heldBy[nft][tokenId] != 0 || nft == address(usdc)", "nft == address(usdc)"),
    ("the owner can name USDC as an NFT", " || nft == address(usdc)) revert NotStray", ") revert NotStray"),
    ("the fee has no ceiling", "if (next > MAX_FEE_BPS) revert BadConfig();", ""),
    ("a collection can call back in", "function settle(uint256 id) external nonReentrant {", "function settle(uint256 id) external {"),
    ("a new contract is live at once", "        _setPaused(true);\n", ""),
]


def forge(project: pathlib.Path, *arguments: str) -> tuple[int, str]:
    settings = {**os.environ, "FOUNDRY_VIA_IR": "false", "FOUNDRY_DISABLE_NIGHTLY_WARNING": "1"}
    run = subprocess.run(["forge", *arguments], cwd=project, env=settings, capture_output=True, text=True)
    return run.returncode, run.stdout + run.stderr


def prepare(base: pathlib.Path) -> None:
    """A compiled copy with only what the tests need. The old contract would only slow the build down."""
    (base / "src").mkdir(parents=True)
    shutil.copy(ROOT / SOURCE, base / SOURCE)
    shutil.copytree(ROOT / "src/vendor", base / "src/vendor")
    shutil.copytree(ROOT / "test/v4", base / "test/v4")
    os.symlink(ROOT / "lib", base / "lib")
    shutil.copy(ROOT / "foundry.toml", base)
    code, output = forge(base, "test")
    if code:
        sys.exit(f"The unchanged contract fails its own tests:\n{output[-2000:]}")


def check(index: int, base: pathlib.Path, work: pathlib.Path) -> tuple[bool, str]:
    name, old, new = MUTANTS[index]
    source = (ROOT / SOURCE).read_text()
    if source.count(old) != 1:
        return False, f"STALE     {name}: the code to change occurs {source.count(old)} times"
    copy = work / str(index)
    shutil.copytree(base, copy, symlinks=True)
    (copy / SOURCE).write_text(source.replace(old, new))
    code, output = forge(copy, "test", "--threads", "2", "--fail-fast")
    if "Suite result" not in output:
        return False, f"BROKEN    {name}: does not compile\n{output[-600:]}"
    if code == 0:
        return False, f"SURVIVED  {name}"
    failed = re.findall(r"^\[FAIL.*\] (\w+)\(", output, re.MULTILINE)
    return True, f"caught    {name}: {', '.join(dict.fromkeys(failed))}"


def main() -> int:
    jobs = int(sys.argv[1]) if len(sys.argv) > 1 else 8
    with tempfile.TemporaryDirectory() as directory, concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        work = pathlib.Path(directory)
        prepare(work / "base")
        # The control: a copy with only a comment added must pass, or "caught" would mean nothing.
        MUTANTS.append(("CONTROL", "// --- seller ---", "// --- seller, control ---"))
        results = list(pool.map(lambda i: check(i, work / "base", work), range(len(MUTANTS))))
    control = results.pop()[1] == "SURVIVED  CONTROL"
    caught = sum(ok for ok, _ in results)
    print("\n".join(line for _, line in results))
    print(f"{caught} of {len(results)} deliberate faults were caught; the unchanged control {'passed' if control else 'FAILED'}")
    return 0 if control and caught == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
