import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withFullCatalog } from "./full-catalog-fixture.js";
test("global disk quote refuses import before its first staged blob when only3bytes remain", async () => {
  let admitted = false;
  await expect(
    withFullCatalog(
      async () => {
        admitted = true;
      },
      { headroom: 3 },
    ),
  ).rejects.toMatchObject({ code: "PORTABILITY_CAPACITY", status: 429 });
  expect(admitted).toBe(false);
});
test("the4byte hold is counted before writer admission and survives an unknown writer", async () => {
  await withFullCatalog(
    async (f) => {
      const cap = async () =>
        (
          await f.db.root.query(
            "SELECT temporary_byte_cap::text cap FROM portability_jobs WHERE id=$1",
            [f.jobId],
          )
        ).rows[0].cap;
      expect(await cap()).toBe("4");
      const writer = randomUUID(),
        origin = randomUUID();
      await f.worker((tx) =>
        tx.query(
          "SELECT * FROM public.portability_register_writer($1,$2,$3,$4,$5,$6,$7)",
          [
            f.jobId,
            f.fence,
            writer,
            randomUUID(),
            "attachment",
            origin,
            "local",
          ],
        ),
      );
      await f.worker((tx) =>
        tx.query("SELECT public.portability_writer_unknown($1,$2,$3,$4)", [
          f.jobId,
          f.fence,
          writer,
          origin,
        ]),
      );
      expect(await cap()).toBe("4");
    },
    { headroom: 4 },
  );
});
