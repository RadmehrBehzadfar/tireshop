import type { Metadata } from "next";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { Card, Rule } from "@/components/ui";
import { safeParseTireSpec, type TireSpec } from "@/lib/tire/spec";

import { guardStudio } from "../guard";

import { BakeClient } from "./BakeClient";

/* Reads a spec off disk and off the query string, so it can never be
   prerendered. The harness is studio tooling — it runs against `npm run dev`. */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Bake",
  description: "Render a tire spec to a GLB and transparent stills on the locked rig.",
  robots: { index: false, follow: false },
};

const SPEC_DIR = path.join(process.cwd(), "src", "lib", "tire", "specs");

/* The sku becomes a path segment, so it is matched, never sanitised — a
   rejected name is safer than a cleaned one. */
const SKU_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type LoadResult =
  | { kind: "spec"; spec: TireSpec }
  | { kind: "empty"; available: string[] }
  | { kind: "error"; title: string; issues: string[]; available: string[] };

async function listSpecs(): Promise<string[]> {
  try {
    const entries = await readdir(SPEC_DIR);
    return entries
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .sort();
  } catch {
    return [];
  }
}

async function loadSpec(params: {
  sku?: string;
  spec?: string;
}): Promise<LoadResult> {
  const available = await listSpecs();

  if (params.spec) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(params.spec);
    } catch (err) {
      return {
        kind: "error",
        title: "The ?spec= parameter is not valid JSON",
        issues: [err instanceof Error ? err.message : String(err)],
        available,
      };
    }
    const result = safeParseTireSpec(parsed);
    return result.ok
      ? { kind: "spec", spec: result.spec }
      : { kind: "error", title: "The spec in ?spec= did not validate", issues: result.issues, available };
  }

  if (!params.sku) return { kind: "empty", available };

  if (!SKU_RE.test(params.sku)) {
    return {
      kind: "error",
      title: "That sku is not a usable name",
      issues: [
        `${JSON.stringify(params.sku)} must be lowercase letters, digits and single hyphens — it becomes a directory name.`,
      ],
      available,
    };
  }

  let raw: string;
  try {
    raw = await readFile(path.join(SPEC_DIR, `${params.sku}.json`), "utf8");
  } catch {
    return {
      kind: "error",
      title: `No spec file for ${params.sku}`,
      issues: [`Expected src/lib/tire/specs/${params.sku}.json`],
      available,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      kind: "error",
      title: `src/lib/tire/specs/${params.sku}.json is not valid JSON`,
      issues: [err instanceof Error ? err.message : String(err)],
      available,
    };
  }

  const result = safeParseTireSpec(parsed);
  if (!result.ok) {
    return {
      kind: "error",
      title: `src/lib/tire/specs/${params.sku}.json did not validate`,
      issues: result.issues,
      available,
    };
  }
  if (result.spec.sku !== params.sku) {
    return {
      kind: "error",
      title: "The sku inside the file does not match its filename",
      issues: [
        `The file is ${params.sku}.json but its "sku" is ${JSON.stringify(result.spec.sku)}. The sku names the output directory, so the two must agree.`,
      ],
      available,
    };
  }
  return { kind: "spec", spec: result.spec };
}

function SpecList({ available }: { available: string[] }) {
  if (available.length === 0) {
    return (
      <p className="text-body text-steel">
        There are no spec files in <code className="text-chrome">src/lib/tire/specs/</code> yet.
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-s-2">
      {available.map((sku) => (
        <li key={sku}>
          <a
            className="font-mono text-mono-spec text-steel underline decoration-edge underline-offset-4 hover:text-torch"
            href={`/studio/bake?sku=${encodeURIComponent(sku)}`}
          >
            ?sku={sku}
          </a>
        </li>
      ))}
    </ul>
  );
}

export default async function BakePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Also checked in ../layout.tsx; repeated here because this page reads the disk.
  await guardStudio();
  const params = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const result = await loadSpec({ sku: first(params.sku), spec: first(params.spec) });

  if (result.kind === "spec") return <BakeClient spec={result.spec} />;

  return (
    <main className="mx-auto w-full max-w-[900px] px-s-4 py-s-9 md:px-s-7">
      <p className="font-mono text-mono-label text-torch">Studio · Bake</p>
      <h1 className="mt-s-3 text-heading text-chrome">
        {result.kind === "empty" ? "Pick a tire spec" : result.title}
      </h1>
      <Rule kind="accent" className="mt-s-4" />

      {result.kind === "error" && (
        <Card className="mt-s-6" padding="s-5">
          <p className="font-mono text-mono-label text-steel">Problems</p>
          <ul className="mt-s-3 flex flex-col gap-s-2">
            {result.issues.map((issue) => (
              <li key={issue} className="font-mono text-[13px] leading-[20px] text-chrome">
                {issue}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="mt-s-4" padding="s-5">
        <p className="font-mono text-mono-label text-steel">Available specs</p>
        <div className="mt-s-3">
          <SpecList available={result.available} />
        </div>
        <p className="mt-s-5 text-small text-steel">
          Or pass a whole spec inline as <code className="text-chrome">?spec=</code> with URL-encoded
          JSON. See <code className="text-chrome">docs/PHOTO-TO-TIRE.md</code>.
        </p>
      </Card>
    </main>
  );
}
