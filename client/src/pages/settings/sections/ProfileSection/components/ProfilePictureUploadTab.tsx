/**
 * Upload tab of the ProfilePictureUpload modal: large preview plus the
 * Upload/Change and Remove buttons. ProfilePictureUpload owns the mutations.
 */

import { Trash2, Loader2, Upload } from "lucide-react";
import { ProtectedImage } from "@/components/session/ProtectedImage";
import { Button } from "@/components/ui/button";
import { TabsContent } from "@/components/ui/tabs";
import { InitialsAvatar } from "./InitialsAvatar";

interface ProfilePictureUploadTabProps {
  profilePictureUrl: string | null | undefined;
  userName: string;
  isUploading: boolean;
  isDeleting: boolean;
  onChooseFile: () => void;
  onRemove: () => void;
}

export function ProfilePictureUploadTab({
  profilePictureUrl,
  userName,
  isUploading,
  isDeleting,
  onChooseFile,
  onRemove,
}: ProfilePictureUploadTabProps) {
  return (
    <TabsContent value="upload" className="mt-0">
      {/* Large Avatar Preview - 160px */}
      <div className="p-8 flex justify-center bg-muted/20">
        {profilePictureUrl ? (
          <ProtectedImage
            src={profilePictureUrl}
            alt="Profile"
            className="w-40 h-40 rounded-full object-cover object-center border-4 border-background shadow-lg"
          />
        ) : (
          <InitialsAvatar
            name={userName}
            size="lg"
            className="border-4 border-background"
          />
        )}
      </div>

      {/* Action Buttons */}
      <div className="p-4 flex flex-col gap-3 border-t">
        <Button
          className="w-full"
          onClick={onChooseFile}
          disabled={isUploading}
        >
          {isUploading ? (
            <>
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              Uploading...
            </>
          ) : (
            <>
              <Upload className="w-4 h-4 mr-2" />
              {profilePictureUrl ? "Change Photo" : "Upload Photo"}
            </>
          )}
        </Button>

        {profilePictureUrl && (
          <Button
            variant="outline"
            className="w-full text-destructive hover:text-destructive hover:bg-destructive/10"
            onClick={onRemove}
            disabled={isDeleting}
          >
            <Trash2 className="w-4 h-4 mr-2" />
            Remove Photo
          </Button>
        )}
      </div>
    </TabsContent>
  );
}
