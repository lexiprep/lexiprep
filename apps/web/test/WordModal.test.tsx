import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { WordModal, type WordModalInitial } from "../src/components/WordModal";
import * as api from "../src/lib/api";
import { toast } from "sonner";
import type { WordDetail } from "../src/lib/api";

vi.mock("../src/lib/api", () => ({
  getWordDetail: vi.fn(),
  setWordStatus: vi.fn(),
  clearWordStatus: vi.fn(),
  addWordNote: vi.fn(),
  updateWordNote: vi.fn(),
  deleteWordNote: vi.fn(),
  generateAiDefinition: vi.fn(),
  generateAiSynonyms: vi.fn(),
  checkUsage: vi.fn(),
  ApiError: class ApiError extends Error {},
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const detail = (over: Partial<WordDetail> = {}): WordDetail => ({
  word: "ocean",
  lemma: "ocean",
  count: 8,
  level: "B1",
  example: "the deep ocean",
  status: null,
  forms: [{ word: "ocean", count: 8, example: null }],
  definition: [{ pos: "noun", gloss: "a large body of salt water" }],
  notes: [],
  aiDefinition: null,
  aiSynonyms: null,
  aiDefinitionEnabled: false,
  ...over,
});

const aiMeaning = {
  status: "done" as const,
  senses: [{ pos: "noun", gloss: "a very large sea" }],
  error: null,
};

function renderModal(
  initial?: WordModalInitial,
  onStatusChange?: (word: string, status: api.UserWordStatus | null) => void,
  bookScoped?: boolean,
  onClose = vi.fn(),
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return {
    onClose,
    ...render(
      <WordModal
        bookId="book-1"
        word="ocean"
        language="en"
        source="book"
        bookScoped={bookScoped}
        initial={initial}
        onStatusChange={onStatusChange}
        onClose={onClose}
      />,
      { wrapper },
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks(); // module-level mocks retain call history across tests otherwise
  vi.mocked(api.setWordStatus).mockResolvedValue({ ok: true, count: 1 });
  vi.mocked(api.clearWordStatus).mockResolvedValue({ ok: true });
  vi.mocked(api.addWordNote).mockResolvedValue({ id: "note-1", note: "god of the sea here" });
});

describe("WordModal", () => {
  it("renders the word, level, example and definition", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail());
    renderModal();

    expect(await screen.findByRole("heading", { name: "ocean" })).toBeInTheDocument();
    expect(await screen.findByText("B1")).toBeInTheDocument();
    expect(
      await screen.findByText("a large body of salt water"),
    ).toBeInTheDocument();
    // The example renders with the studied word bolded (so it splits "the deep" / "ocean").
    expect(screen.getByText(/the deep/)).toBeInTheDocument();
    expect(screen.getByText("ocean", { selector: ".ctx-hl" })).toBeInTheDocument();
  });

  it("bolds the studied word and its surface forms in the context line", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(
      detail({
        example: "the deep oceans and the calm ocean",
        forms: [
          { word: "ocean", count: 8, example: null },
          { word: "oceans", count: 2, example: null },
        ],
      }),
    );
    renderModal();

    const bolded = await screen.findAllByText(/oceans?/, { selector: ".ctx-hl" });
    expect(bolded.map((n) => n.textContent)).toEqual(["oceans", "ocean"]);
  });

  it("paints the row data instantly and loads the definition in parallel", () => {
    // The detail request never resolves: the modal must still show what the row knows.
    vi.mocked(api.getWordDetail).mockReturnValue(new Promise<WordDetail>(() => {}));
    renderModal({
      word: "ocean",
      level: "B1",
      count: 8,
      status: null,
      example: "the deep ocean",
    });

    expect(screen.getByRole("heading", { name: "ocean" })).toBeInTheDocument();
    expect(screen.getByText("B1")).toBeInTheDocument();
    expect(screen.getByText(/the deep/)).toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument(); // definition still pending
  });

  it("reflects the new status instantly when a button is clicked", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ status: null }));
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: "Known" }));
    // Optimistic: the button shows active immediately, without awaiting the request.
    expect(screen.getByRole("button", { name: "✓ Known" })).toBeInTheDocument();
    await waitFor(() =>
      expect(api.setWordStatus).toHaveBeenCalledWith("ocean", "known", "en", "book", undefined),
    );
  });

  it("resets the button and toasts when the request fails", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ status: null }));
    vi.mocked(api.setWordStatus).mockRejectedValue(new Error("network down"));
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: "Known" }));
    expect(screen.getByRole("button", { name: "✓ Known" })).toBeInTheDocument();

    // On failure the optimistic state rolls back and a toast is shown.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Known" })).toBeInTheDocument(),
    );
    expect(toast.error).toHaveBeenCalledWith("network down");
  });

  it("marks a word as learning when its status is unset", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ status: null }));
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: "Learning" }));
    await waitFor(() =>
      expect(api.setWordStatus).toHaveBeenCalledWith("ocean", "learning", "en", "book", undefined),
    );
  });

  it("clears the status when the active button is clicked again (toggle off)", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ status: "learning" }));
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: "✓ Learning" }));
    await waitFor(() =>
      expect(api.clearWordStatus).toHaveBeenCalledWith("ocean", "en", "book"),
    );
    expect(api.setWordStatus).not.toHaveBeenCalled();
  });

  // The host (e.g. the book page) owns its word list and freezes the review batch. The modal
  // must hand it a status change via onStatusChange — and never refetch the list itself — so
  // marking a word from the modal drops it from the batch without pulling new words in.
  it("notifies the host via onStatusChange after a status change succeeds", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ status: null }));
    const onStatusChange = vi.fn();
    renderModal(undefined, onStatusChange);

    fireEvent.click(await screen.findByRole("button", { name: "Known" }));
    await waitFor(() =>
      expect(onStatusChange).toHaveBeenCalledWith("ocean", "known"),
    );
  });

  it("notifies the host with null when the status is cleared (toggle off)", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ status: "learning" }));
    const onStatusChange = vi.fn();
    renderModal(undefined, onStatusChange);

    fireEvent.click(await screen.findByRole("button", { name: "✓ Learning" }));
    await waitFor(() =>
      expect(onStatusChange).toHaveBeenCalledWith("ocean", null),
    );
  });

  it("does NOT notify the host when the status change fails", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ status: null }));
    vi.mocked(api.setWordStatus).mockRejectedValue(new Error("network down"));
    const onStatusChange = vi.fn();
    renderModal(undefined, onStatusChange);

    fireEvent.click(await screen.findByRole("button", { name: "Known" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onStatusChange).not.toHaveBeenCalled();
  });

  it("does NOT notify the host when only a note is saved", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ notes: [] }));
    const onStatusChange = vi.fn();
    renderModal(undefined, onStatusChange);

    // The note editor starts collapsed — open it, then type and save.
    fireEvent.click(await screen.findByRole("button", { name: /add your own note/i }));
    const textarea = await screen.findByPlaceholderText(/Add a meaning/i);
    fireEvent.change(textarea, { target: { value: "god of the sea here" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(api.addWordNote).toHaveBeenCalled());
    expect(onStatusChange).not.toHaveBeenCalled();
  });

  it("saves a per-book note", async () => {
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ notes: [] }));
    renderModal();

    fireEvent.click(await screen.findByRole("button", { name: /add your own note/i }));
    const textarea = await screen.findByPlaceholderText(/Add a meaning/i);
    fireEvent.change(textarea, { target: { value: "god of the sea here" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(api.addWordNote).toHaveBeenCalledWith("book-1", "ocean", "god of the sea here"),
    );
  });

  it("closes via the X, the footer button, the backdrop or Escape — not a tap inside", () => {
    vi.mocked(api.getWordDetail).mockReturnValue(new Promise<WordDetail>(() => {}));
    const { onClose, container } = renderModal();

    fireEvent.click(container.querySelector(".modal")!);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector(".modal-close")!);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(container.querySelector(".modal-close-foot")!);
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(container.querySelector(".modal-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(3);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it("offers the AI button only while the user has no definition of their own", async () => {
    vi.mocked(api.checkUsage).mockResolvedValue({ allowed: true, windows: [] });
    vi.mocked(api.getWordDetail).mockResolvedValue(
      detail({ aiDefinitionEnabled: true, notes: [] }),
    );
    const { unmount } = renderModal(undefined, undefined, true);
    expect(
      await screen.findByRole("button", { name: /AI definition/ }),
    ).toBeInTheDocument();
    unmount();

    vi.mocked(api.getWordDetail).mockResolvedValue(
      detail({
        aiDefinitionEnabled: true,
        notes: [{ id: "n1", note: "my own meaning" }],
      }),
    );
    renderModal(undefined, undefined, true);
    expect(await screen.findByText("my own meaning")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /AI definition/ })).not.toBeInTheDocument();
  });

  it("shows synonyms above the meaning, in their own panel", async () => {
    const synonyms = { status: "done" as const, synonyms: ["sea", "deep"], error: null };
    vi.mocked(api.getWordDetail).mockResolvedValue(detail({ aiSynonyms: synonyms }));
    const { unmount, container } = renderModal(undefined, undefined, true);
    expect(await screen.findByText("sea")).toBeInTheDocument();
    const panels = container.querySelectorAll(".modal-panel");
    expect(panels).toHaveLength(2);
    expect(panels[0]).toHaveTextContent("Synonyms");
    expect(panels[0]).toHaveTextContent("sea");
    expect(panels[1]).toHaveTextContent("Definition");
    expect(panels[1]).toHaveTextContent("a large body of salt water");
    unmount();

    vi.mocked(api.getWordDetail).mockResolvedValue(
      detail({ aiDefinition: aiMeaning, aiSynonyms: synonyms }),
    );
    const second = renderModal(undefined, undefined, true);
    expect(await screen.findByText("sea")).toBeInTheDocument();
    expect(screen.getByText("deep")).toBeInTheDocument();
    const again = second.container.querySelectorAll(".modal-panel");
    expect(again[0]).toHaveTextContent("Synonyms");
    expect(again[1]).toHaveTextContent("AI definition");
    expect(again[1]).toHaveTextContent("a very large sea");
  });

  it("offers the synonyms button above the user's own definition", async () => {
    vi.mocked(api.checkUsage).mockResolvedValue({ allowed: true, windows: [] });
    vi.mocked(api.getWordDetail).mockResolvedValue(
      detail({ aiDefinitionEnabled: true, notes: [{ id: "n1", note: "my own meaning" }] }),
    );
    const { container } = renderModal(undefined, undefined, true);
    const button = await screen.findByRole("button", { name: /AI synonyms/ });
    const panels = container.querySelectorAll(".modal-panel");
    expect(panels[0]).toContainElement(button);
    expect(panels[1]).toHaveTextContent("my own meaning");
  });

  it("waits for the synonyms a definition it watched finish, instead of offering the button", async () => {
    vi.mocked(api.checkUsage).mockResolvedValue({ allowed: true, windows: [] });
    vi.mocked(api.getWordDetail)
      .mockResolvedValueOnce(
        detail({
          aiDefinitionEnabled: true,
          aiDefinition: { status: "pending", senses: null, error: null },
        }),
      )
      .mockResolvedValue(detail({ aiDefinitionEnabled: true, aiDefinition: aiMeaning }));
    const { container } = renderModal(undefined, undefined, true);

    expect(await screen.findByText(/Finding synonyms/)).toBeInTheDocument();
    const panels = container.querySelectorAll(".modal-panel");
    expect(panels[0]).toHaveTextContent("Finding synonyms");
    expect(panels[1]!.textContent).toMatch(/Generating from this book/);

    expect(await screen.findByText("a very large sea", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByText(/Finding synonyms/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /AI synonyms/ })).not.toBeInTheDocument();
    const after = container.querySelectorAll(".modal-panel");
    expect(after[0]).toHaveTextContent("Finding synonyms");
    expect(after[1]).toHaveTextContent("a very large sea");
  });
});
