-- Customer photos and files are kept with the chat, for staff to see.
ALTER TABLE "chat_messages" ADD COLUMN "photoNote" TEXT;

CREATE TABLE "chat_attachments" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "fileName" TEXT,
    "size" INTEGER NOT NULL,
    "storagePath" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_attachments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "chat_attachments_messageId_idx" ON "chat_attachments"("messageId");
ALTER TABLE "chat_attachments" ADD CONSTRAINT "chat_attachments_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Offers the chat assistant may tell customers about.
CREATE TABLE "chat_offers" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "startsOn" TEXT,
    "endsOn" TEXT,
    "endAssumed" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "needsReview" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL DEFAULT 'ADMIN',
    "postId" TEXT,
    "permalink" TEXT,
    "postedAt" TIMESTAMP(3),
    "editedByStaff" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_offers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "chat_offers_postId_key" ON "chat_offers"("postId");
CREATE INDEX "chat_offers_branchId_isActive_idx" ON "chat_offers"("branchId", "isActive");

ALTER TABLE "chatbot_settings" ADD COLUMN "learnOffersFromPosts" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "offersCheckedAt" TIMESTAMP(3),
ADD COLUMN "offersCheckError" TEXT;

ALTER TABLE "chat_post_contexts" ADD COLUMN "offerCheckedAt" TIMESTAMP(3),
ADD COLUMN "offerCaption" TEXT;
