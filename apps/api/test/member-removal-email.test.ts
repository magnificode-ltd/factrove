import { describe, expect, it } from "vitest";
import {
  buildMemberRemovalNoticeEmail,
  buildMemberRemovalRecipientEmail,
} from "../src/mail/member-removal-email.js";

const shared = {
  supportEmail: "library@example.com",
  siteUrl: "http://localhost:3000",
  logoUrl: null,
};

describe("member removal email", () => {
  it("tells the recipient who transferred the artifacts", () => {
    const message = buildMemberRemovalRecipientEmail({
      ...shared,
      email: "ada@example.com",
      ownerName: "Ada Owner",
      memberName: "Bea Member",
      organizationName: "Ada lab",
      artifactCount: 2,
    });
    expect(message.to).toBe("ada@example.com");
    expect(message.text).toContain("Ada Owner removed Bea Member from Ada lab and transferred 2 artifacts to you.");
    expect(message.html).toContain("Ada Owner removed Bea Member from Ada lab and transferred 2 artifacts to you.");
    expect(message.text).toContain("library@example.com");
  });

  it("tells the removed member whether artifacts were transferred or deleted", () => {
    const transferred = buildMemberRemovalNoticeEmail({
      ...shared,
      email: "bea@example.com",
      organizationName: "Ada lab",
      artifactCount: 1,
      action: "transfer",
      recipientName: "Ada Owner",
    });
    expect(transferred.text).toContain("You were removed from Ada lab.");
    expect(transferred.text).toContain("Your 1 artifact was transferred to Ada Owner.");
    expect(transferred.html).toContain("Your 1 artifact was transferred to Ada Owner.");

    const deleted = buildMemberRemovalNoticeEmail({
      ...shared,
      email: "bea@example.com",
      organizationName: "Ada lab",
      artifactCount: 3,
      action: "delete",
      recipientName: "",
    });
    expect(deleted.text).toContain("You were removed from Ada lab.");
    expect(deleted.text).toContain("Your 3 artifacts were deleted.");
    expect(deleted.text).not.toContain("transferred");
  });

  it("says nothing about artifacts when the member had none", () => {
    const message = buildMemberRemovalNoticeEmail({
      ...shared,
      email: "bea@example.com",
      organizationName: "Ada lab",
      artifactCount: 0,
      action: "delete",
      recipientName: "",
    });
    expect(message.text).toContain("You were removed from Ada lab.");
    expect(message.text.toLowerCase()).not.toContain("artifact");
    expect(message.html.toLowerCase()).not.toContain("artifact");
  });
});
