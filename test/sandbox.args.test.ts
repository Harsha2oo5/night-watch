import { describe, expect, it } from "vitest";
import {
  CONTAINER_EXTRA_CA_PATH,
  CONTAINER_WORKDIR,
  DEFAULT_LIMITS,
  EXTRA_CA_ENV,
  SANDBOX_ENV,
  SANDBOX_IMAGE,
  SANDBOX_LABEL,
  buildDockerArgs,
  toDockerHostPath,
} from "../src/tools/sandbox.js";

const base = { name: "night-watch-abc", worktreePath: "C:\\work\\lodash", command: "npm test" };

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

describe("buildDockerArgs", () => {
  it("runs a named, auto-removed container", () => {
    const args = buildDockerArgs(base);
    expect(args[0]).toBe("run");
    expect(args).toContain("--rm");
    expect(valueAfter(args, "--name")).toBe("night-watch-abc");
  });

  it("labels the container so a stale one can be found later", () => {
    const args = buildDockerArgs(base);
    expect(valueAfter(args, "--label")).toBe("night-watch.sandbox=1");
    expect(SANDBOX_LABEL).toBe("night-watch.sandbox=1");
    expect(valueAfter(args, "--name")).toBe("night-watch-abc");
  });

  it("mounts the worktree at /work and sets it as the working directory", () => {
    const args = buildDockerArgs(base);
    expect(valueAfter(args, "-v")).toBe(`C:\\work\\lodash:${CONTAINER_WORKDIR}`);
    expect(valueAfter(args, "-w")).toBe("/work");
  });

  it("applies resource limits, with defaults and overrides", () => {
    const defaults = buildDockerArgs(base);
    expect(valueAfter(defaults, "--memory")).toBe(DEFAULT_LIMITS.memory);
    expect(valueAfter(defaults, "--cpus")).toBe(DEFAULT_LIMITS.cpus);
    expect(valueAfter(defaults, "--pids-limit")).toBe(String(DEFAULT_LIMITS.pidsLimit));

    const custom = buildDockerArgs({ ...base, memory: "512m", cpus: "1", pidsLimit: 64 });
    expect(valueAfter(custom, "--memory")).toBe("512m");
    expect(valueAfter(custom, "--cpus")).toBe("1");
    expect(valueAfter(custom, "--pids-limit")).toBe("64");
  });

  it("passes only the allowlisted environment variables", () => {
    const args = buildDockerArgs(base);
    const envValues = args.flatMap((arg, i) => (args[i - 1] === "-e" ? [arg] : []));
    const expected = Object.entries(SANDBOX_ENV).map(([k, v]) => `${k}=${v}`);
    expect(envValues).toEqual(expected);
    expect(envValues).toContain("CI=true");
    expect(args).not.toContain("--env-file");
  });

  it("does not leak host environment variables", () => {
    const previous = process.env.NIGHT_WATCH_FAKE_SECRET;
    process.env.NIGHT_WATCH_FAKE_SECRET = "hunter2-value";
    try {
      const joined = buildDockerArgs(base).join(" ");
      expect(joined).not.toContain("hunter2-value");
      expect(joined).not.toContain("NIGHT_WATCH_FAKE_SECRET");
    } finally {
      if (previous === undefined) {
        delete process.env.NIGHT_WATCH_FAKE_SECRET;
      } else {
        process.env.NIGHT_WATCH_FAKE_SECRET = previous;
      }
    }
  });

  it("keeps the default bridge network (no --network flag)", () => {
    expect(buildDockerArgs(base)).not.toContain("--network");
  });

  it("ends with image, sh, -c and the command as a single element", () => {
    const command = 'npm ci && npm test; echo "$HOME" | cat';
    const args = buildDockerArgs({ ...base, command });
    expect(args.slice(-4)).toEqual([SANDBOX_IMAGE, "sh", "-c", command]);
  });

  it("uses a custom image when given", () => {
    expect(buildDockerArgs({ ...base, image: "node:20" }).slice(-4)[0]).toBe("node:20");
  });

  it("adds no certificate mount or TLS variables when no extra CA is set", () => {
    const args = buildDockerArgs(base);
    expect(args.filter((arg) => arg === "-v")).toHaveLength(1);
    expect(args.join(" ")).not.toContain("extra-ca");
    expect(args.join(" ")).not.toContain("NODE_EXTRA_CA_CERTS");
    expect(args.join(" ")).not.toContain("NPM_CONFIG_CAFILE");
  });

  describe("with an extra CA certificate", () => {
    const withCa = { ...base, extraCaCertPath: "C:\\work\\state\\extra-ca.pem" };

    it("mounts the file read-only at /certs/extra-ca.pem", () => {
      const args = buildDockerArgs(withCa);
      const mounts = args.flatMap((arg, i) => (args[i - 1] === "-v" ? [arg] : []));
      expect(mounts).toEqual([
        `C:\\work\\lodash:${CONTAINER_WORKDIR}`,
        `C:\\work\\state\\extra-ca.pem:${CONTAINER_EXTRA_CA_PATH}:ro`,
      ]);
      expect(CONTAINER_EXTRA_CA_PATH).toBe("/certs/extra-ca.pem");
    });

    it("adds NODE_EXTRA_CA_CERTS and NPM_CONFIG_CAFILE to the env allowlist, and nothing else", () => {
      const args = buildDockerArgs(withCa);
      const envValues = args.flatMap((arg, i) => (args[i - 1] === "-e" ? [arg] : []));
      expect(envValues).toEqual([
        "CI=true",
        "NODE_EXTRA_CA_CERTS=/certs/extra-ca.pem",
        "NPM_CONFIG_CAFILE=/certs/extra-ca.pem",
      ]);
      expect(Object.keys(EXTRA_CA_ENV)).toEqual(["NODE_EXTRA_CA_CERTS", "NPM_CONFIG_CAFILE"]);
    });

    it("never turns TLS verification off", () => {
      const joined = buildDockerArgs(withCa).join(" ");
      expect(joined).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
      expect(joined).not.toMatch(/strict-ssl/i);
    });

    it("still ends with image, sh, -c and the command", () => {
      expect(buildDockerArgs(withCa).slice(-4)).toEqual([SANDBOX_IMAGE, "sh", "-c", "npm test"]);
    });
  });
});

describe("toDockerHostPath", () => {
  it("keeps a Windows path in the form Docker Desktop accepts", () => {
    expect(toDockerHostPath("C:\\Users\\me\\work\\job")).toBe("C:\\Users\\me\\work\\job");
  });

  it("normalizes mixed separators and dot segments in a Windows path", () => {
    expect(toDockerHostPath("C:/Users/me/./work//job")).toBe("C:\\Users\\me\\work\\job");
  });

  it("keeps a POSIX absolute path", () => {
    expect(toDockerHostPath("/home/me/work/../work/job")).toBe("/home/me/work/job");
  });

  it("rejects a relative path", () => {
    expect(() => toDockerHostPath("work/job")).toThrow(/absolute/);
  });
});
