import { Routes, Route, Navigate } from "react-router-dom";
import { Toaster } from "sonner";
import { useTheme } from "./lib/theme";
import { Protected } from "./components/Protected";
import { Layout } from "./components/Layout";
import { LookupsPage } from "./pages/LookupsPage";
import { LoginPage } from "./pages/LoginPage";
import { BooksPage } from "./pages/BooksPage";
import { BookMenuPage } from "./pages/BookMenuPage";
import { BookPage } from "./pages/BookPage";
import { AllBooksPage } from "./pages/AllBooksPage";
import { BookSettingsPage } from "./pages/BookSettingsPage";
import { DictionaryPage } from "./pages/DictionaryPage";
import { ReadingPage } from "./pages/ReadingPage";
import { LearningPage } from "./pages/LearningPage";
import { ReviewPage } from "./pages/ReviewPage";
import { PreparePage } from "./pages/PreparePage";
import { SettingsPage } from "./pages/SettingsPage";
import { StatsPage } from "./pages/StatsPage";

export function App() {
  const { resolved } = useTheme();
  return (
    <>
      <Toaster position="bottom-right" richColors closeButton theme={resolved} />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route
          element={
            <Protected>
              <Layout />
            </Protected>
          }
        >
          <Route path="/" element={<BooksPage />} />
          <Route path="/learning" element={<LearningPage />} />
          <Route path="/lookups" element={<LookupsPage />} />
          <Route path="/review" element={<ReviewPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/books/:id/prepare" element={<PreparePage />} />
          <Route path="/books/:id/recaps" element={<PreparePage recaps />} />
          <Route path="/stats" element={<StatsPage />} />
          {/* Static, so it wins over /books/:id — "all" is never a book id. */}
          <Route path="/books/all" element={<AllBooksPage />} />
          <Route path="/books/:id" element={<BookMenuPage />} />
          <Route path="/books/:id/vocabulary" element={<BookPage />} />
          <Route path="/books/:id/cards" element={<BookPage cardMode />} />
          <Route path="/books/:id/settings" element={<BookSettingsPage />} />
          <Route path="/books/:id/reading" element={<ReadingPage />} />
        </Route>
        {/* Outside the layout on purpose: the dictionary is used mid-reading, so no nav. */}
        <Route
          path="/books/:id/dictionary"
          element={
            <Protected>
              <DictionaryPage />
            </Protected>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  );
}
