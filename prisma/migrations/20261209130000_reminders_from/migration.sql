-- "Start fresh" for Home and the bell: per brand, reminders that fell due before this time are not shown. Additive: one empty column.
ALTER TABLE "BrandSettings" ADD COLUMN "remindersFrom" TIMESTAMP(3);
