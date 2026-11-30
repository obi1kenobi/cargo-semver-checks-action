import os = require("os");

import * as crypto from "crypto";
import { glob } from "glob";
import { hashElement } from "folder-hash";
import * as exec from "@actions/exec";
import * as rustCore from "@actions-rs/core";

export function getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    } else {
        return String(error);
    }
}

export function getPlatformMatchingTarget(platform = os.platform(), arch = os.arch()): string {
    const rustArch = arch === "arm64" ? "aarch64" : "x86_64";
    switch (platform) {
        case "linux":
            return `${rustArch}-unknown-linux-gnu`;
        case "win32":
            return `${rustArch}-pc-windows-msvc`;
        case "darwin":
            return `${rustArch}-apple-darwin`;
        default:
            throw new Error("Unsupported runner");
    }
}

export function optionIfValueProvided(option: string, value?: string): string[] {
    return value ? [option, value] : [];
}

export function optionFromList(option: string, values: string[]): string[] {
    return values.map((value) => [option, value]).flat();
}

export async function hashFolderContent(path: string): Promise<string> {
    const node = await hashElement(path, { encoding: "hex", folders: { ignoreRootName: true } });
    return node.hash;
}

export async function hashFiles(patterns: string[] = []): Promise<string> {
    const files = await glob(patterns);
    const nodes = await Promise.all(files.sort().map((filename) => hashElement(filename)));

    const hasher = crypto.createHash("md5");
    nodes.forEach((node) => hasher.update(node.hash));
    return hasher.digest("hex");
}

function makeExecOptions(stdout: { s: string }): exec.ExecOptions {
    return {
        listeners: {
            stdout: (buffer: Buffer): void => {
                stdout.s += buffer.toString();
            },
        },
    };
}

function removeWhitespaces(str: string): string {
    return str.trim().replace(/\s/g, "-");
}

export async function getRustcVersion(): Promise<string> {
    const stdout = { s: "" };
    await exec.exec("rustc", ["--version"], makeExecOptions(stdout));
    return removeWhitespaces(stdout.s);
}

export async function getCargoSemverChecksVersion(cargo: rustCore.Cargo): Promise<string> {
    const stdout = { s: "" };
    await cargo.call(["semver-checks", "--version"], makeExecOptions(stdout));
    return removeWhitespaces(stdout.s);
}
