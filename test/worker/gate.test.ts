import { describe, expect, it } from "vitest";
import { outcomeOfResponse } from "../../src/worker/gate";
import { errorResponse } from "../../src/worker/http";

describe("outcomeOfResponse", () => {
  it("takes the code errorResponse noted, without parsing the body", async () => {
    const response = errorResponse("not_found", "no such key", "req-1");
    // Every clone would tee the body; the noted code needs none.
    response.clone = () => {
      throw new Error("cloned");
    };
    expect(await outcomeOfResponse(response)).toEqual({
      status: 404,
      error: "not_found",
    });
  });

  it("reads the code from the body of any other error response", async () => {
    const response = Response.json(
      { error: "idempotency_conflict" },
      { status: 409 },
    );
    expect(await outcomeOfResponse(response)).toEqual({
      status: 409,
      error: "idempotency_conflict",
    });
  });

  it("names no code a body gives that is not one of ours", async () => {
    const response = Response.json({ error: "made_up" }, { status: 400 });
    expect(await outcomeOfResponse(response)).toEqual({
      status: 400,
      error: null,
    });
  });
});
