import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  DEFAULT_DENYLIST,
  HostGate,
  MAX_BACKOFF_MS,
  Semaphore,
  hostMatchesDenylist,
  isAllowedCandidate,
  normalizeUrl,
  parseRobots,
  robotsAllows,
} from "@/lib/obscura/policy";

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/);
const tld = fc.constantFrom("com", "co.in", "net", "org", "in", "co.uk");

describe("DEFAULT_DENYLIST (examples)", () => {
  it("contains the ten required entries", () => {
    expect([...DEFAULT_DENYLIST].sort()).toEqual(
      [
        "google.com/travel",
        "skyscanner",
        "makemytrip",
        "booking.com",
        "expedia",
        "agoda",
        "kayak",
        "goibibo",
        "cleartrip",
        "tripadvisor",
      ].sort(),
    );
  });

  it("blocks a dotless aggregator on every TLD and subdomain", () => {
    expect(hostMatchesDenylist("skyscanner.com")).toBe(true);
    expect(hostMatchesDenylist("www.skyscanner.co.in")).toBe(true);
  });

  it("matches google.com/travel only with the path prefix", () => {
    expect(hostMatchesDenylist("www.google.com/travel/flights")).toBe(true);
    expect(hostMatchesDenylist("google.com/travel")).toBe(true);
    expect(hostMatchesDenylist("google.com/maps")).toBe(false);
    expect(hostMatchesDenylist("google.com")).toBe(false);
    expect(hostMatchesDenylist("google.com/travelogue")).toBe(false);
  });

  it("does not match a host that merely contains the entry inside a label", () => {
    expect(hostMatchesDenylist("notbooking.com")).toBe(false);
    expect(hostMatchesDenylist("mykayakshop.com")).toBe(false);
  });

  it("documents that robots 4xx handling is the caller's job: empty rules allow everything", () => {
    expect(robotsAllows(parseRobots(""), "/anything", "TripGenieBot")).toBe(true);
  });
});

describe("Property 6: Denylist matching", () => {
  // **Validates: Requirements 4.4, 4.5**
  const hostEntries = DEFAULT_DENYLIST.filter((e) => !e.includes("/"));

  it("an entry and any subdomain of it are denied (dotted entries)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...hostEntries.filter((e) => e.includes("."))), fc.array(label, { maxLength: 3 }), (d, prefix) => {
        expect(hostMatchesDenylist(d)).toBe(true);
        expect(hostMatchesDenylist([...prefix, d].join("."))).toBe(true);
        expect(hostMatchesDenylist([...prefix, d].join(".").toUpperCase())).toBe(true);
      }),
    );
  });

  it("a dotless entry is denied on every TLD with any subdomain prefix", () => {
    fc.assert(
      fc.property(fc.constantFrom(...hostEntries.filter((e) => !e.includes("."))), fc.array(label, { maxLength: 3 }), tld, (d, prefix, t) => {
        expect(hostMatchesDenylist(d)).toBe(true);
        expect(hostMatchesDenylist([...prefix, d, t].join("."))).toBe(true);
      }),
    );
  });

  it("path entries are denied under the path prefix only", () => {
    fc.assert(
      fc.property(fc.array(label, { maxLength: 2 }), fc.stringMatching(/^[a-z]{1,8}$/), (prefix, rest) => {
        const host = [...prefix, "google.com"].join(".");
        expect(hostMatchesDenylist(host + "/travel/" + rest)).toBe(true);
        expect(hostMatchesDenylist(host + "/" + rest + "x")).toBe(rest + "x" === "travel");
      }),
    );
  });

  it("any host without a denied label or denied dotted suffix is allowed", () => {
    const dotted = hostEntries.filter((e) => e.includes("."));
    const dotless = hostEntries.filter((e) => !e.includes("."));
    fc.assert(
      fc.property(fc.array(label, { minLength: 1, maxLength: 4 }), tld, (labels, t) => {
        const host = [...labels, t].join(".");
        fc.pre(!host.split(".").some((l) => dotless.includes(l)));
        fc.pre(!dotted.some((e) => host === e || host.endsWith("." + e)));
        expect(hostMatchesDenylist(host)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("extra entries extend the list and never throw on odd input", () => {
    fc.assert(
      fc.property(label, tld, (l, t) => {
        const host = `${l}x.${t}`;
        fc.pre(!hostMatchesDenylist(host));
        expect(hostMatchesDenylist(host, [host])).toBe(true);
        expect(hostMatchesDenylist("sub." + host, [host])).toBe(true);
      }),
    );
    fc.assert(
      fc.property(fc.string(), fc.array(fc.string(), { maxLength: 3 }), (h, extra) => {
        expect(typeof hostMatchesDenylist(h, extra)).toBe("boolean");
      }),
    );
  });

  it("isAllowedCandidate rejects denylisted hosts and keeps others without the fragment", () => {
    fc.assert(
      fc.property(fc.constantFrom(...hostEntries), label, tld, (d, p, t) => {
        const host = d.includes(".") ? `${p}.${d}` : `${p}.${d}.${t}`;
        expect(isAllowedCandidate(`https://${host}/page`)).toBeNull();
      }),
    );
    expect(isAllowedCandidate("https://www.google.com/travel/flights")).toBeNull();
    expect(isAllowedCandidate("https://example.org/a?b=1#frag")).toBe("https://example.org/a?b=1");
  });
});

describe("Property 3 (string part): non-https strings are never allowed candidates", () => {
  // **Validates: Requirements 4.4, 4.5**
  it("returns null for any string that is not an absolute https URL", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string().filter((s) => !/^\s*https:\/\//i.test(s)),
          fc.webUrl({ validSchemes: ["http", "ftp"] }),
          fc.constantFrom("javascript:alert(1)", "//example.com/x", "/relative/path", "example.com", "", "   ", "data:text/html,hi", "file:///etc/passwd"),
        ),
        (s) => {
          expect(isAllowedCandidate(s)).toBeNull();
          expect(normalizeUrl(s)).toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  it("returns null for non-string input and for credentials in an https URL", () => {
    fc.assert(
      fc.property(fc.anything().filter((v) => typeof v !== "string"), (v) => {
        expect(isAllowedCandidate(v)).toBeNull();
      }),
    );
    expect(isAllowedCandidate("https://user:pw@example.org/")).toBeNull();
    expect(normalizeUrl("https://user:pw@example.org/")).toBeNull();
  });

  it("normalizeUrl drops query and fragment and lowercases the host", () => {
    fc.assert(
      fc.property(label, fc.stringMatching(/^[a-z0-9]{0,6}$/), fc.stringMatching(/^[a-z0-9]{1,6}$/), (h, path, q) => {
        expect(normalizeUrl(`https://${h.toUpperCase()}.org/${path}?${q}=1#f`)).toBe(`https://${h}.org/${path}`);
      }),
    );
  });
});

describe("Property 7: Robots rules", () => {
  // **Validates: Requirements 4.6**
  const AGENT = "TripGenieBot";

  it("parseRobots never throws and returns groups for any text", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.fullUnicodeString(), fc.lorem()), (text) => {
        const r = parseRobots(text);
        expect(Array.isArray(r.groups)).toBe(true);
        expect(typeof robotsAllows(r, "/x", AGENT)).toBe("boolean");
      }),
    );
    expect(() => parseRobots(undefined as unknown as string)).not.toThrow();
  });

  it("Disallow: /private blocks every path under it and allows every path outside", () => {
    const suffix = fc.stringMatching(/^[A-Za-z0-9/_.-]{0,12}$/);
    for (const agentLine of ["User-agent: TripGenieBot", "User-agent: *", "user-agent: tripgeniebot"]) {
      const rules = parseRobots(`${agentLine}\nDisallow: /private\n`);
      fc.assert(
        fc.property(suffix, (s) => {
          expect(robotsAllows(rules, "/private" + s, AGENT)).toBe(false);
          expect(robotsAllows(rules, "/private" + s + "?q=1", AGENT)).toBe(false);
        }),
      );
      fc.assert(
        fc.property(suffix, (s) => {
          const path = "/" + s;
          fc.pre(!path.startsWith("/private"));
          expect(robotsAllows(rules, path, AGENT)).toBe(true);
        }),
      );
    }
  });

  it("the specific agent group beats '*', and the longest rule wins with Allow on ties", () => {
    const specific = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: TripGenieBot\nDisallow: /private\n");
    expect(robotsAllows(specific, "/open", AGENT)).toBe(true);
    expect(robotsAllows(specific, "/private/a", AGENT)).toBe(false);
    expect(robotsAllows(specific, "/open", "OtherBot")).toBe(false);

    const longest = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/public\n");
    expect(robotsAllows(longest, "/private/public/x", AGENT)).toBe(true);
    expect(robotsAllows(longest, "/private/secret", AGENT)).toBe(false);

    const tie = parseRobots("User-agent: *\nDisallow: /a\nAllow: /a\n");
    expect(robotsAllows(tie, "/a", AGENT)).toBe(true);
  });

  it("no matching group or an empty Disallow allows everything; wildcards and $ work", () => {
    expect(robotsAllows(parseRobots("User-agent: OtherBot\nDisallow: /\n"), "/x", AGENT)).toBe(true);
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow:\n"), "/x", AGENT)).toBe(true);
    const w = parseRobots("User-agent: *\nDisallow: /*.pdf$\n");
    expect(robotsAllows(w, "/a/b.pdf", AGENT)).toBe(false);
    expect(robotsAllows(w, "/a/b.pdf?x=1", AGENT)).toBe(true);
    expect(robotsAllows(w, "/a/b.html", AGENT)).toBe(true);
  });
});

describe("Property 8: Rate limit, concurrency and block back-off", () => {
  // **Validates: Requirements 4.7, 4.8, 4.9**
  const hostArb = fc.constantFrom("a.example.org", "b.example.org", "c.example.org");

  it("opens of the same host are at least intervalMs apart under any schedule", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.array(fc.tuple(hostArb, fc.integer({ min: 0, max: 2000 })), { maxLength: 60 }),
        (interval, steps) => {
          const gate = new HostGate({ intervalMs: interval, blockTtlMs: 1000 });
          const opened = new Map<string, number[]>();
          let now = 0;
          for (const [host, dt] of steps) {
            now += dt;
            if (gate.canOpen(host, now)) {
              gate.recordOpen(host, now);
              opened.set(host, [...(opened.get(host) ?? []), now]);
            }
          }
          for (const times of opened.values()) {
            for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(interval);
          }
        },
      ),
    );
  });

  it("host keys are case-insensitive and hosts are independent", () => {
    const gate = new HostGate({ intervalMs: 1000, blockTtlMs: 1000 });
    gate.recordOpen("A.Example.org", 0);
    expect(gate.canOpen("a.example.org", 500)).toBe(false);
    expect(gate.canOpen("b.example.org", 500)).toBe(true);
    expect(gate.canOpen("a.example.org", 1000)).toBe(true);
  });

  it("back-off is max(blockTtl, min(RetryAfter, 21600 s)) and never above 6 hours", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10 * MAX_BACKOFF_MS }),
        fc.oneof(
          fc.integer({ min: -100, max: 100_000 }),
          fc.double({ noNaN: false }),
          fc.constant(undefined),
        ),
        fc.integer({ min: 0, max: 1_000_000 }),
        (ttl, ra, now) => {
          const gate = new HostGate({ intervalMs: 0, blockTtlMs: ttl });
          const backoff = gate.markBlocked("h.example.org", now, ra as number | undefined);
          const ttlEff = Math.min(ttl, MAX_BACKOFF_MS);
          const raMs =
            typeof ra === "number" && Number.isFinite(ra) && ra > 0 ? Math.min(ra, 21600) * 1000 : 0;
          expect(backoff).toBe(Math.min(Math.max(ttlEff, raMs), MAX_BACKOFF_MS));
          expect(backoff).toBeLessThanOrEqual(MAX_BACKOFF_MS);
          expect(gate.isBlocked("h.example.org", now + backoff - 1)).toBe(backoff > 0);
          expect(gate.canOpen("h.example.org", now + backoff - 1)).toBe(backoff === 0);
          expect(gate.isBlocked("h.example.org", now + backoff)).toBe(false);
          expect(gate.canOpen("h.example.org", now + backoff)).toBe(true);
        },
      ),
    );
  });

  it("a blocked host stays blocked for later checks and other hosts are unaffected", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), fc.array(fc.integer({ min: 0, max: 99_999 }), { maxLength: 20 }), (ttl, offsets) => {
        const gate = new HostGate({ intervalMs: 0, blockTtlMs: ttl });
        gate.markBlocked("x.example.org", 0);
        for (const o of offsets.filter((n) => n < ttl)) {
          expect(gate.canOpen("x.example.org", o)).toBe(false);
          expect(gate.canOpen("y.example.org", o)).toBe(true);
        }
      }),
    );
  });

  it("a Semaphore never has more than cap in flight and releases are idempotent", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 25 }),
        async (cap, ticks) => {
          const sem = new Semaphore(cap);
          let max = 0;
          let done = 0;
          await Promise.all(
            ticks.map(async (t) => {
              const release = await sem.acquire();
              max = Math.max(max, sem.inFlight);
              expect(sem.inFlight).toBeLessThanOrEqual(cap);
              for (let i = 0; i < t; i++) await Promise.resolve();
              release();
              release();
              done++;
            }),
          );
          expect(max).toBeLessThanOrEqual(cap);
          expect(done).toBe(ticks.length);
          expect(sem.inFlight).toBe(0);
        },
      ),
    );
  });

  it("Semaphore clamps a non-positive or non-finite cap to 1", async () => {
    for (const cap of [0, -3, NaN, Infinity]) {
      const sem = new Semaphore(cap);
      const r1 = await sem.acquire();
      let second = false;
      const p = sem.acquire().then((r) => {
        second = true;
        return r;
      });
      await Promise.resolve();
      expect(second).toBe(false);
      r1();
      (await p)();
      expect(sem.inFlight).toBe(0);
    }
  });
});
