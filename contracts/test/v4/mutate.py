#!/usr/bin/env python3
"""Breaks LabxRaffleV4 one small way at a time and checks that its tests notice.

    python3 contracts/test/v4/mutate.py [jobs] [only mutants whose description contains this]

Each mutant gets its own copy of the project, so the checkout is never touched. The copies use the compiler's older
pipeline, which builds ten times faster and behaves the same, and Sepolia's gas prices, which are the harsher ones. Exits 1
if any mutant survives.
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
RULES = ["--hardfork", "amsterdam", "--no-match-contract", "ForkTest"]

# (what breaks, the code, its replacement)
MUTANTS = [
    ("listing works while paused", "        if (paused) revert IsPaused();\n        if (operator != seller)", "        if (operator != seller)"),
    ("a third party can list", "if (operator != seller) revert OnlySellerCanList();", ""),
    ("an expired permit works", "if (block.timestamp > expiresAt) revert PermitExpired();", ""),
    ("a permit does not cover the terms", "_checkPermit(seller, nft, tokenId, keccak256(encoded), expiresAt, permit);", "_checkPermit(seller, nft, tokenId, keccak256(abi.encode(expiresAt)), expiresAt, permit);"),
    ("any signature works", "if (ECDSA.recover(digest, signature) != verifier) revert BadPermit();", "ECDSA.recover(digest, signature);"),
    ("a held NFT can be listed twice", "heldBy[nft][tokenId] != 0 || IERC721(nft)", "IERC721(nft)"),
    ("an NFT need not have arrived", " || IERC721(nft).ownerOf(tokenId) != address(this)) revert NftNotReceived", ") revert NftNotReceived"),
    ("the seller is charged a share they were not shown", "        if (listing.feeBps != feeBps) revert FeeChanged();\n", ""),
    ("an unreachable minimum is accepted", " || listing.minEntrants > listing.packages[0].supply", ""),
    ("a zero minimum is accepted", "listing.minEntrants == 0 || ", ""),
    ("an end date in the past is accepted", "listing.endsAt <= block.timestamp || ", ""),
    ("an end date beyond 180 days is accepted", " || listing.endsAt > latest", ""),
    ("six packages are accepted", "inputs.length > MAX_PACKAGES", "inputs.length > MAX_PACKAGES + 1"),
    ("a free package is accepted", "input.price == 0 || ", ""),
    ("a stranger can let a raffle go ahead", "msg.sender != r.seller || r.phase != Phase.Open || block.timestamp >= r.endsAt || r.entrants == 0", "r.phase != Phase.Open || block.timestamp >= r.endsAt || r.entrants == 0"),
    ("a raffle can go ahead after its end", " || block.timestamp >= r.endsAt || r.entrants == 0", " || r.entrants == 0"),
    ("a raffle can go ahead with nobody in it", " || r.entrants == 0) {", ") {"),
    ("a dated raffle can be ended early", "        if (r.openEnded) {\n", "        {\n"),
    ("going ahead does not end an open-ended raffle", "        if (r.openEnded) {\n            r.endsAt = uint40(block.timestamp);\n", "        if (r.openEnded) {\n"),
    ("going ahead does not waive the minimum", "            r.minimumWaived = true;\n", ""),
    ("a raffle that needs nothing can be waved on", "        } else if (!r.openEnded) {\n            // It goes ahead by itself on its end date.\n            revert CannotGoAhead();\n", ""),
    ("packages stay kept after the seller goes ahead", "if (!_minimumMet(r) && uint256(r.entrants)", "if (uint256(r.entrants)"),
    ("the seller can cancel after going ahead", "return !_minimumMet(r) && (msg.sender == r.seller", "return r.entrants < r.minEntrants && (msg.sender == r.seller"),
    ("buying works while paused", "        if (paused) revert IsPaused();\n        Raffle storage r", "        Raffle storage r"),
    ("buying works after the end", "if (r.phase != Phase.Open || block.timestamp >= r.endsAt) revert NotOnSale();", "if (r.phase != Phase.Open) revert NotOnSale();"),
    ("buying works at the exact end", "block.timestamp >= r.endsAt) revert NotOnSale();", "block.timestamp > r.endsAt) revert NotOnSale();"),
    ("the seller can enter", "if (buyer == r.seller) revert SellerCannotEnter();", ""),
    ("buying nothing is accepted", "quantity == 0 || ", ""),
    ("anyone can buy a raffle out below its minimum", "        if (!_minimumMet(r) && uint256(r.entrants) + cheapest.supply - cheapest.sold < r.minEntrants) {\n            revert ReservedForNewEntrants();\n        }\n", ""),
    ("one package too many is kept for new entrants", "cheapest.sold < r.minEntrants) {", "cheapest.sold <= r.minEntrants) {"),
    ("only dear packages are kept for new entrants", "uint256(r.entrants) + cheapest.supply - cheapest.sold < r.minEntrants", "uint256(r.entrants) + r.packagesLeft < r.minEntrants"),
    ("the first package need not be the cheapest", "            if (input.price < inputs[0].price) revert BadListing();\n", ""),
    ("a purchase is recorded with the wrong quantity", "uint8(packageId), quantity);\n        r.purchaseCount", "uint8(packageId), 1);\n        r.purchaseCount"),
    ("a purchase is recorded for the wrong package", "uint56(entriesEnd), uint8(packageId), quantity)", "uint56(entriesEnd), 0, quantity)"),
    ("repeat buyers count twice", "if (entrant.paid == 0) r.entrants += 1;", "r.entrants += 1;"),
    ("selling out does not end the raffle", "        if (r.packagesLeft == 0) {\n            r.endsAt = uint40(block.timestamp);\n", "        if (r.packagesLeft == 0) {\n"),
    ("the terms a buyer accepted are lost", "quantity, entries, cost, terms);", "quantity, entries, cost, bytes32(0));"),
    ("an order charges whoever sends it", "_enter(order.buyer, order.id", "_enter(msg.sender, order.id"),
    ("an order is not tied to its payment", "bytes32 nonce = keccak256(abi.encode(order));", "bytes32 nonce = order.salt;"),
    ("an order never expires", "cost, 0, order.validBefore, nonce", "cost, 0, type(uint256).max, nonce"),
    ("a draw can start early", "if (r.phase != Phase.Open || block.timestamp < r.endsAt) revert NotEnded();", "if (r.phase != Phase.Open) revert NotEnded();"),
    ("a draw can start below the minimum", "if (!_minimumMet(r)) revert MinimumNotMet();\n        r.phase = Phase.Drawing;", "r.phase = Phase.Drawing;"),
    ("a late draw is refused", "if (r.phase != Phase.Open || block.timestamp < r.endsAt) revert NotEnded();", "if (r.phase != Phase.Open || block.timestamp < r.endsAt || block.timestamp > r.endsAt + RECOVERY_DELAY) revert NotEnded();"),
    ("a draw can be underpaid", "        if (msg.value < fee) revert DrawFeeTooLow(fee);\n", ""),
    ("overpaid draw fees are kept", "        if (msg.value > fee) Address.sendValue(payable(msg.sender), msg.value - fee);\n", ""),
    ("Chainlink answers after too few blocks", "CONFIRMATIONS = 10;", "CONFIRMATIONS = 3;"),
    ("Chainlink's answer has too little gas", "CALLBACK_GAS = 100_000;", "CALLBACK_GAS = 60_000;"),
    ("a draw can be repeated", "        r.phase = Phase.Drawing;\n", ""),
    ("anyone can supply the random number", "if (msg.sender != address(vrf)) revert NotChainlink();", ""),
    ("a late result counts", " || block.timestamp >= r.since + RECOVERY_DELAY) return;", ") return;"),
    ("a result can be replaced", "if (r.phase != Phase.Drawing || block.timestamp >= r.since", "if (block.timestamp >= r.since"),
    ("Chainlink's answer has to create storage", "        r.randomWord = requestId;\n", ""),
    ("the wrong entry wins", "if (_purchases[id][middle].entriesEnd > entry) high", "if (_purchases[id][middle].entriesEnd >= entry) high"),
    ("a cancelled raffle still names a winner", "if (r.phase != Phase.Drawn && r.phase != Phase.Settled) return address(0);", "if (r.phase < Phase.Drawn) return address(0);"),
    ("the seller is paid without delivery", "if (_sendNft(r, winnerOf(id))) {", "_sendNft(r, winnerOf(id));\n        if (true) {"),
    ("a stuck prize is refunded too early", "} else if (block.timestamp >= r.since + RECOVERY_DELAY) {", "} else if (true) {"),
    ("one failed delivery is enough for a refund", "if (!r.deliveryFailed) {", "if (!r.deliveryFailed && block.timestamp < r.since + RECOVERY_DELAY) {"),
    ("the three days do not start at the failure", "            r.deliveryFailed = true;\n            r.since = uint40(block.timestamp);\n", "            r.deliveryFailed = true;\n"),
    ("a starved delivery counts as a failure", "            if (gasBefore < GAS_TO_DELIVER) revert NftNotDelivered();\n", ""),
    ("a delivery is not checked", "if (IERC721(nft).ownerOf(tokenId) != to) revert NftNotDelivered();", ""),
    ("anyone can take a prize", "        if (msg.sender != address(this)) revert OnlySelf();\n        IERC721", "        IERC721"),
    ("anyone can take the money", "        if (msg.sender != address(this)) revert OnlySelf();\n        usdc", "        usdc"),
    ("the fee uses today's rate", "sales * r.feeBps / 10_000", "sales * feeBps / 10_000"),
    ("LABx is not paid", "        _pay(treasury, fee);\n", ""),
    ("a raffle can be cancelled while a result is due", "if (r.phase == Phase.Drawing) return block.timestamp >= r.since + RECOVERY_DELAY;", "if (r.phase == Phase.Drawing) return true;"),
    ("a drawn raffle can be cancelled", "if (r.phase != Phase.Open) return false;", "if (r.phase == Phase.None || r.phase >= Phase.Settled) return false;"),
    ("anyone can cancel a running raffle", "msg.sender == owner() || block.timestamp >= r.endsAt + RECOVERY_DELAY", "true"),
    ("an undrawn raffle can be stuck", " || block.timestamp >= r.endsAt + RECOVERY_DELAY) return true;", ") return true;"),
    ("the seller can cancel after the minimum", "return !_minimumMet(r) && (msg.sender", "return (msg.sender"),
    ("a paid-out raffle still looks funded", "        r.balance = 0;\n", ""),
    ("a refunded raffle still looks funded", "            r.balance -= uint96(amount);\n", ""),
    ("a hopeless prize does not go back to the seller", "        if (_sendNft(r, r.seller)) emit NftReturned(id, r.seller);\n    }\n\n    function _payOut", "    }\n\n    function _payOut"),
    ("LABx's share can be sent to the contract itself", "next == address(0) || next == address(this)", "next == address(0)"),
    ("a refund can be repeated", "            entrant.paid = 0;\n", ""),
    ("a running raffle can be refunded", "if (r.phase != Phase.Cancelled) revert NotCancelled();", ""),
    ("an NFT is forgotten after a failed return", "revert NftNotDelivered();\n            return false;", "revert NftNotDelivered();\n            delete heldBy[r.nft][r.tokenId];\n            return false;"),
    ("a withdrawal can be repeated", "        owed[account] = 0;\n", ""),
    ("a stranger can collect someone's money", "usdc.safeTransfer(account, amount);", "usdc.safeTransfer(msg.sender, amount);"),
    ("a refused payment is lost", "        owed[to] += amount;\n", ""),
    ("the owner can take a prize", "heldBy[nft][tokenId] != 0 || nft == address(usdc)", "nft == address(usdc)"),
    ("the owner can name USDC as an NFT", " || nft == address(usdc)) revert NotStray", ") revert NotStray"),
    ("the fee has no ceiling", "if (next > MAX_FEE_BPS) revert BadConfig();", ""),
    ("a collection can call back in", "function settle(uint256 id) external nonReentrant {", "function settle(uint256 id) external {"),
    ("the contract can lose its owner", "    function renounceOwnership() public pure override {\n        revert BadConfig();\n    }\n", ""),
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
    shutil.copytree(ROOT / "test/v4", base / "test/v4", ignore=shutil.ignore_patterns("Fork.t.sol"))
    os.symlink(ROOT / "lib", base / "lib")
    shutil.copy(ROOT / "foundry.toml", base)
    code, output = forge(base, "test", *RULES)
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
    code, output = forge(copy, "test", *RULES, "--threads", "2", "--fail-fast")
    if "Suite result" not in output:
        return False, f"BROKEN    {name}: does not compile\n{output[-600:]}"
    if code == 0:
        return False, f"SURVIVED  {name}"
    failed = re.findall(r"^\[FAIL.*\] (\w+)\(", output, re.MULTILINE)
    return True, f"caught    {name}: {', '.join(dict.fromkeys(failed))}"


def main() -> int:
    jobs = int(sys.argv[1]) if len(sys.argv) > 1 else 8
    if len(sys.argv) > 2:
        MUTANTS[:] = [mutant for mutant in MUTANTS if sys.argv[2] in mutant[0]]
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
