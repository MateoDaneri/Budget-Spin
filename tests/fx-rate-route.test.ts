import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/src/auth/session", () => ({ getCurrentSession: vi.fn() }));
vi.mock("@/src/db/repository", () => ({ listCurrencies: vi.fn() }));
vi.mock("@/src/finance/fx-resolver", () => ({ resolveAutoFxRate: vi.fn() }));
import { getCurrentSession } from "@/src/auth/session";
import { listCurrencies } from "@/src/db/repository";
import { resolveAutoFxRate } from "@/src/finance/fx-resolver";
import { GET } from "@/app/api/fx-rate/route";

const SESSION = { userId: "local", username: "user" };
const request = (qs = "base=USD&quote=UYU") => new Request(`http://localhost/api/fx-rate?${qs}`);

afterEach(() => {
  vi.resetAllMocks();
});

describe("/api/fx-rate", () => {
  it("returns 401 JSON without a session and does no work", async () => {
    vi.mocked(getCurrentSession).mockResolvedValueOnce(null);
    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized." });
    expect(listCurrencies).not.toHaveBeenCalled();
    expect(resolveAutoFxRate).not.toHaveBeenCalled();
  });

  it("serves the Itaú Link auto rate with a session and forwards date/direction", async () => {
    vi.mocked(getCurrentSession).mockResolvedValueOnce(SESSION);
    vi.mocked(listCurrencies).mockReturnValueOnce([{ code: "USD" }, { code: "UYU" }] as ReturnType<typeof listCurrencies>);
    const rate = {
      base: "USD",
      quote: "UYU",
      rate: 40.9,
      buyRate: 40.9,
      sellRate: 42.6,
      date: "2026-12-15",
      source: "itau_link" as const
    };
    vi.mocked(resolveAutoFxRate).mockResolvedValueOnce(rate);
    const response = await GET(request("base=USD&quote=UYU&date=2026-12-15&direction=income"));
    expect(response.status).toBe(200);
    expect(resolveAutoFxRate).toHaveBeenCalledWith({
      base: "USD",
      quote: "UYU",
      date: "2026-12-15",
      direction: "income"
    });
    expect(await response.json()).toEqual(rate);
  });

  it("rejects malformed date parameters with 400", async () => {
    vi.mocked(getCurrentSession).mockResolvedValueOnce(SESSION);
    vi.mocked(listCurrencies).mockReturnValueOnce([{ code: "USD" }, { code: "UYU" }] as ReturnType<typeof listCurrencies>);
    const response = await GET(request("base=USD&quote=UYU&date=not-a-date"));
    expect(response.status).toBe(400);
    expect(resolveAutoFxRate).not.toHaveBeenCalled();
  });

  it("hides provider errors behind a fixed message", async () => {
    vi.mocked(getCurrentSession).mockResolvedValueOnce(SESSION);
    vi.mocked(listCurrencies).mockReturnValueOnce([{ code: "USD" }, { code: "UYU" }] as ReturnType<typeof listCurrencies>);
    vi.mocked(resolveAutoFxRate).mockRejectedValueOnce(new Error("FX provider returned HTTP 503 internal detail"));
    const response = await GET(request());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Could not fetch FX rate." });
  });
});
