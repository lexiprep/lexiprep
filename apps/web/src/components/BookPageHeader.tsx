import { Link, useParams } from "react-router-dom";

export function BookPageHeader({ title }: { title?: string }) {
  const { id } = useParams();
  return (
    <div className="book-page-header">
      <Link to={`/books/${id}`} className="linkbtn" aria-label="Back to book">
        ← Book
      </Link>
      {title && <h1>{title}</h1>}
    </div>
  );
}
