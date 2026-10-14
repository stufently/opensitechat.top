import { expect, test } from "vitest";
import {
  restorePrivacyFunctionOwners,
  verifyPrivacyFunctionOwners,
} from "../../scripts/operations/privacy-ownership.js";
import { attachmentDatabase } from "./helpers/database.js";

test("the released and portability capability owners match the trusted restore manifest", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    await verifyPrivacyFunctionOwners(db.root);
    const functions = await db.root.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_namespace s ON s.oid=p.pronamespace WHERE r.rolname='osc_privacy' AND s.nspname='public'",
    );
    expect(functions.rows[0]?.n).toBe(179);
    await db.root.query(
      "ALTER FUNCTION public.portability_export_start(uuid,integer) OWNER TO CURRENT_USER",
    );
    await expect(verifyPrivacyFunctionOwners(db.root)).rejects.toThrow();
  } finally {
    await db.stop();
  }
});

test("the no-owner restore manifest restores and verifies the private provenance table owner", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    await db.root.query(
      "ALTER TABLE public.portability_export_provenance OWNER TO CURRENT_USER",
    );
    await expect(verifyPrivacyFunctionOwners(db.root)).rejects.toThrow();
    await restorePrivacyFunctionOwners(db.root);
    await verifyPrivacyFunctionOwners(db.root);
    const restored = await db.root.query<{
      owner: string;
      can_delete: boolean;
    }>(
      "SELECT pg_get_userbyid(c.relowner) AS owner, has_table_privilege('osc_privacy',c.oid,'DELETE') AS can_delete FROM pg_class c WHERE c.oid='public.portability_export_provenance'::regclass",
    );
    expect(restored.rows[0]).toEqual({
      owner: "osc_privacy",
      can_delete: true,
    });
    await db.root.query(
      "ALTER TABLE public.portability_export_provenance NO FORCE ROW LEVEL SECURITY",
    );
    await expect(restorePrivacyFunctionOwners(db.root)).rejects.toThrow();
  } finally {
    await db.stop();
  }
});

test("transfer and runtime restore own only the five fixed private tables with FORCE RLS", async () => {
  const db = attachmentDatabase();
  try {
    await db.start();
    for (const table of [
      "portability_transfer_gates",
      "portability_transfer_credentials",
      "portability_transfer_enrollments",
      "portability_import_lineage",
      "portability_import_lineage_maps",
    ]) {
      await db.root.query(`ALTER TABLE public.${table} OWNER TO CURRENT_USER`);
      await expect(verifyPrivacyFunctionOwners(db.root)).rejects.toThrow();
      await restorePrivacyFunctionOwners(db.root);
      await verifyPrivacyFunctionOwners(db.root);
      const row = (
        await db.root.query(
          "SELECT pg_get_userbyid(relowner) AS owner,relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass",
          [`public.${table}`],
        )
      ).rows[0];
      expect(row).toEqual({
        owner: "osc_privacy",
        relrowsecurity: true,
        relforcerowsecurity: true,
      });
    }
    await db.root.query(
      "ALTER TABLE public.portability_transfer_credentials NO FORCE ROW LEVEL SECURITY",
    );
    await expect(restorePrivacyFunctionOwners(db.root)).rejects.toThrow();
  } finally {
    await db.stop();
  }
});
