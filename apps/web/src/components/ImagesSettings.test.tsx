import type { ImageModel, ImageSettings, ProviderConnection, UpdateImageSettingsRequest } from "@rei/protocol";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/test/render.tsx";
import { ImagesSettings, providerEditHref } from "./ImagesSettings.tsx";

const gemini: ProviderConnection = {
  id: "gemini",
  name: "Gemini",
  kind: "gemini",
  auth: "api_key",
  connected: true,
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  models: ["gemini-3-flash"],
  imageModels: ["gemini-nano-banana-3", "gemini-nano-banana-3-lite"],
};
const openai: ProviderConnection = {
  id: "openai",
  name: "OpenAI",
  kind: "openai",
  auth: "oauth",
  connected: true,
  models: [],
};
const models: ImageModel[] = [
  { id: "codex/gpt-image-2", provider: "codex", providerName: "OpenAI", model: "gpt-image-2", edits: true },
  {
    id: "gemini/gemini-nano-banana-3",
    provider: "gemini",
    providerName: "Gemini",
    model: "gemini-nano-banana-3",
    edits: true,
  },
];

function setup(saved: Partial<ImageSettings> = {}, connections: ProviderConnection[] = [gemini, openai]) {
  let current: ImageSettings = { imageModel: null, editModel: null, defaults: {}, models, ...saved };
  const api = {
    getCodexImages: vi.fn(async () => ({ enabled: true, signedIn: true, pending: false })),
    startCodexImagesSignIn: vi.fn(),
    cancelCodexImagesSignIn: vi.fn(),
    signOutCodexImages: vi.fn(),
    getProviders: vi.fn(async () => ({ connections })),
    checkImageModel: vi.fn(async () => ({
      ok: true,
      message: "An image came back.",
      image: "iVBORw0KGgo=",
      mimeType: "image/png",
    })),
    getImageSettings: vi.fn(async () => current),
    updateImageSettings: vi.fn(async (req: UpdateImageSettingsRequest) => {
      current = {
        ...current,
        ...(req.imageModel !== undefined ? { imageModel: req.imageModel } : {}),
        ...(req.editModel !== undefined ? { editModel: req.editModel } : {}),
        ...(req.defaults ? { defaults: req.defaults } : {}),
      };
      return current;
    }),
  };
  render(<ImagesSettings api={api as never} />);
  return api;
}

it("lists the image providers: the OpenAI sign-in, then each Gemini provider's image models with a link to its editor", async () => {
  setup();
  await screen.findByRole("heading", { name: "OpenAI" });
  const geminiSection = await screen.findByRole("region", { name: "Gemini images" });
  const list = await within(geminiSection).findByRole("list", { name: "Gemini image models" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  expect(within(geminiSection).getByRole("link", { name: "Edit provider" }).getAttribute("href")).toBe(
    providerEditHref("gemini"),
  );
  expect(providerEditHref("gemini")).toBe("/settings/providers?edit=gemini");
  expect(within(geminiSection).getByText(/which Google bills/)).toBeTruthy();
});

it("points to the Chat tab when there is no Gemini provider", async () => {
  setup({}, [openai]);
  expect(await screen.findByText(/No Gemini provider yet/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Add one under Chat" }).getAttribute("href")).toBe("/settings/providers");
});

it("checks one image model and shows the image, or the provider's error", async () => {
  const api = setup();
  const list = await screen.findByRole("list", { name: "Gemini image models" });
  const [first, second] = within(list).getAllByRole("button", { name: "Check image" });
  fireEvent.click(first!);
  const image = await screen.findByRole("img", { name: "Check result from gemini-nano-banana-3" });
  expect(image.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  expect(api.checkImageModel).toHaveBeenCalledWith("gemini", "gemini-nano-banana-3");

  api.checkImageModel.mockResolvedValueOnce({ ok: false, message: "Gemini refused the API key." } as never);
  fireEvent.click(second!);
  expect(await screen.findByText("Gemini refused the API key.")).toBeTruthy();
  expect(api.checkImageModel).toHaveBeenLastCalledWith("gemini", "gemini-nano-banana-3-lite");
});

it("saves the image model, edit model and defaults; Codex is the default until a model is chosen", async () => {
  const api = setup();
  const imageModel = (await screen.findByLabelText("Image model")) as HTMLSelectElement;
  expect(imageModel.value).toBe("");
  expect(within(imageModel).getByRole("option", { name: "Codex while signed in" })).toBeTruthy();
  fireEvent.change(imageModel, { target: { value: "gemini/gemini-nano-banana-3" } });
  fireEvent.change(screen.getByLabelText("Edit model"), { target: { value: "codex/gpt-image-2" } });
  fireEvent.change(screen.getByLabelText("Aspect ratio"), { target: { value: "16:9" } });
  fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "2K" } });
  fireEvent.change(screen.getByLabelText("Background"), { target: { value: "transparent" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByText("Saved.");
  expect(api.updateImageSettings).toHaveBeenCalledWith({
    imageModel: "gemini/gemini-nano-banana-3",
    editModel: "codex/gpt-image-2",
    defaults: { aspectRatio: "16:9", resolution: "2K", background: "transparent" },
  });

  // Back to a provider default drops the field.
  fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(api.updateImageSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaults: { aspectRatio: "16:9", background: "transparent" } }),
    ),
  );
});

it("marks a saved model that no longer exists as missing", async () => {
  setup({ imageModel: "gemini/gone-model" });
  const imageModel = (await screen.findByLabelText("Image model")) as HTMLSelectElement;
  expect(imageModel.value).toBe("gemini/gone-model");
  expect(within(imageModel).getByRole("option", { name: "gemini/gone-model (missing)" })).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("not set up anymore");
});
