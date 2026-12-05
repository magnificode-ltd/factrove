-- Stored format is mime_type. HTML and Markdown are the only values.
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_mime_type_check" CHECK ("mime_type" IN ('text/html', 'text/markdown'));
