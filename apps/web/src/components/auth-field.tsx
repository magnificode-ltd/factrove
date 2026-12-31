import type { ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export function AuthField({
  id,
  label,
  className,
  error,
  ...props
}: ComponentProps<"input"> & { id: string; label: string; error?: string | null }) {
  const errorId = `${id}-error`;
  const describedBy = error
    ? (props["aria-describedby"] ? `${props["aria-describedby"]} ${errorId}` : errorId)
    : props["aria-describedby"];
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        className={cn("h-11 bg-white px-3 text-base md:text-base", className)}
        {...props}
        aria-invalid={error ? true : props["aria-invalid"]}
        aria-describedby={describedBy}
      />
      {error ? (
        <p id={errorId} role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
