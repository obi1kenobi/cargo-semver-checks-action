import * as path from "path";
import { mkdtemp } from "fs/promises";
import * as core from "@actions/core";
import * as github from "@actions/github";
import * as exec from "@actions/exec";
import * as io from "@actions/io";
import * as toolCache from "@actions/tool-cache";
import * as rustCore from "@actions-rs/core";

import {
    getErrorMessage,
    getPlatformMatchingTarget,
    getRustcVersion,
    optionFromList,
    optionIfValueProvided,
} from "./utils";
import { RustdocCache } from "./rustdoc-cache";

const CARGO_TARGET_DIR = path.join("semver-checks", "target");

function getCheckReleaseArguments(): string[] {
    return [
        optionFromList("--package", rustCore.input.getInputList("package")),
        optionFromList("--exclude", rustCore.input.getInputList("exclude")),
        optionIfValueProvided("--target", rustCore.input.getInput("rust-target")),
        optionIfValueProvided("--manifest-path", rustCore.input.getInput("manifest-path")),
        optionIfValueProvided("--release-type", rustCore.input.getInput("release-type")),
        getFeatureGroup(rustCore.input.getInput("feature-group")),
        optionFromList("--features", rustCore.input.getInputList("features")),
        optionIfValueProvided("--baseline-version", rustCore.input.getInput("baseline-version")),
        optionIfValueProvided("--baseline-rev", rustCore.input.getInput("baseline-rev")),
        optionIfValueProvided("--baseline-root", rustCore.input.getInput("baseline-root")),
        rustCore.input.getInputBool("verbose") ? ["--verbose"] : [],
    ].flat();
}

function getFeatureGroup(name = ""): string[] {
    switch (name) {
        case "all-features":
            return ["--all-features"];
        case "default-features":
            return ["--default-features"];
        case "only-explicit-features":
            return ["--only-explicit-features"];
        case "":
            return [];
        default:
            throw new Error(`Unsupported feature group: ${name}`);
    }
}

function getGitHubToken(): string {
    const token = process.env["GITHUB_TOKEN"] || rustCore.input.getInput("github-token");
    if (!token) {
        throw new Error("Querying the GitHub API is possible only if the GitHub token is set.");
    }
    return token;
}

async function getCargoSemverChecksDownloadURL(target: string, version: string): Promise<string> {
    const octokit = github.getOctokit(getGitHubToken());

    const repo = { owner: "obi1kenobi", repo: "cargo-semver-checks" };
    const release = version
        ? await octokit.rest.repos.getReleaseByTag({ ...repo, tag: `v${version}` })
        : await octokit.rest.repos.getLatestRelease(repo);

    const asset = release.data.assets.find((asset) => {
        return asset["name"].endsWith(`${target}.tar.gz`);
    });

    if (!asset) {
        throw new Error(`Couldn't find a release for target ${target}.`);
    }

    return asset.url;
}

async function installRustUpIfRequested(): Promise<void> {
    const toolchain = rustCore.input.getInput("rust-toolchain") || "stable";
    if (toolchain != "manual") {
        const rustup = await rustCore.RustUp.getOrInstall();
        await rustup.call(["show"]);
        await rustup.setProfile("minimal");
        await rustup.installToolchain(toolchain);

        const target = rustCore.input.getInput("rust-target");
        if (target) {
            await rustup.addTarget(target, toolchain);
        }

        // Setting the environment variable here affects only processes spawned
        // by this action, so it will not override the default toolchain globally.
        process.env["RUSTUP_TOOLCHAIN"] = toolchain;
    }

    // Disable incremental compilation.
    process.env["CARGO_INCREMENTAL"] ||= "0";

    // Enable colors in the output.
    process.env["CARGO_TERM_COLOR"] ||= "always";

    // Enable sparse checkout for crates.io except for Rust 1.66 and 1.67,
    // on which it is unstable.
    if (!process.env["CARGO_REGISTRIES_CRATES_IO_PROTOCOL"]) {
        const rustcVersion = await getRustcVersion();
        if (!rustcVersion.startsWith("rustc-1.66") && !rustcVersion.startsWith("rustc-1.67")) {
            process.env["CARGO_REGISTRIES_CRATES_IO_PROTOCOL"] = "sparse";
        }
    }
}

async function runCargoSemverChecks(command: string): Promise<void> {
    // The default location of the target directory varies depending on whether
    // the action is run inside a workspace or on a single crate. We therefore
    // need to set the target directory explicitly.
    process.env["CARGO_TARGET_DIR"] = CARGO_TARGET_DIR;

    // Pass Cargo's leading "semver-checks" argument even when invoking the binary directly.
    // Only 0.49.0 and later insert it when omitted.
    // https://github.com/obi1kenobi/cargo-semver-checks/pull/1652
    // Releases before 0.21.0 also require the explicit "check-release" subcommand.
    await exec.exec(command, ["semver-checks", "check-release"].concat(getCheckReleaseArguments()));
}

async function installCargoSemverChecksFromPrecompiledBinary(version: string): Promise<void> {
    const url = await getCargoSemverChecksDownloadURL(getPlatformMatchingTarget(), version);

    core.info(`downloading cargo-semver-checks from ${url}`);
    const tarballPath = await toolCache.downloadTool(url, undefined, `token ${getGitHubToken()}`, {
        accept: "application/octet-stream",
    });
    core.info(`extracting ${tarballPath}`);
    const binPath = await toolCache.extractTar(tarballPath, undefined, ["xz"]);

    core.addPath(binPath);
}

async function installCargoSemverChecks(cargo: rustCore.Cargo, requested: string): Promise<void> {
    if (!requested) {
        if (await io.which("cargo-semver-checks")) {
            return;
        }
        core.info("cargo-semver-checks is not installed, installing now...");
    }

    const version = requested === "latest" ? "" : requested;
    try {
        await installCargoSemverChecksFromPrecompiledBinary(version);
    } catch (error) {
        core.info("Failed to download precompiled binary of cargo-semver-checks.");
        core.info(`Error: ${getErrorMessage(error)}`);
        core.info("Installing using cargo install...");

        const args = [
            "install",
            "cargo-semver-checks",
            "--locked",
            ...optionIfValueProvided("--version", version),
        ];
        if (requested) {
            // A previous action step may have put a different release earlier on PATH.
            const root = await mkdtemp(path.join(process.env.RUNNER_TEMP!, "cargo-semver-checks-"));
            await cargo.call([...args, "--root", root]);
            core.addPath(path.join(root, "bin"));
        } else {
            await cargo.call(args);
        }
    }
}

async function run(): Promise<void> {
    const manifestPath = path.resolve(rustCore.input.getInput("manifest-path") || "./");
    const manifestDir = path.extname(manifestPath) ? path.dirname(manifestPath) : manifestPath;

    await installRustUpIfRequested();

    const cargo = await rustCore.Cargo.get();
    const input = rustCore.input.getInput("version");
    const requested = input.replace(/^v(?=\d)/, "");
    const pinned = requested !== "" && requested !== "latest";
    if (pinned && (!/^\d/.test(requested) || !toolCache.isExplicitVersion(requested))) {
        throw new Error(
            `Invalid version input '${input}'. Use 'latest' or an exact cargo-semver-checks version such as '0.49.0'.`,
        );
    }

    await installCargoSemverChecks(cargo, requested);
    core.setOutput("rustc-version", await getRustcVersion());

    let command = "cargo";
    if (requested) {
        // Cargo can prefer its own bin directory over PATH when resolving a subcommand.
        // Run the requested binary directly and point its metadata queries at the selected Cargo.
        command = "cargo-semver-checks";
        process.env["CARGO"] = await io.which("cargo", true);
    }
    const { stdout } = await exec.getExecOutput(command, ["semver-checks", "--version"]);
    const cargoSemverChecksVersion = stdout.trim();
    // Cargo ignores build metadata when matching --version against registry releases.
    if (pinned && cargoSemverChecksVersion !== `cargo-semver-checks ${requested}`) {
        throw new Error(
            `Requested cargo-semver-checks ${requested}, but the binary on PATH reports '${cargoSemverChecksVersion}'.`,
        );
    }

    const cache = new RustdocCache(
        cargoSemverChecksVersion,
        path.join(CARGO_TARGET_DIR, "semver-checks", "cache"),
        manifestDir,
    );

    await cache.restore();
    await runCargoSemverChecks(command);
    await cache.save();
}

async function main() {
    try {
        await run();
    } catch (error) {
        core.setFailed(getErrorMessage(error));
    }
}

main();
