/**
 * Camera tab of the ProfilePictureUpload modal: webcam preview or captured
 * photo, plus Take/Use/Retake buttons. ProfilePictureUpload owns the state.
 */

import type { RefObject } from "react";
import Webcam from "react-webcam";
import { Camera, Loader2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TabsContent } from "@/components/ui/tabs";

interface ProfilePictureCameraTabProps {
  webcamRef: RefObject<Webcam>;
  cameraError: string | null;
  capturedImage: string | null;
  isUploading: boolean;
  onCameraError: () => void;
  onCapture: () => void;
  onUseCaptured: () => void;
  onRetake: () => void;
}

export function ProfilePictureCameraTab({
  webcamRef,
  cameraError,
  capturedImage,
  isUploading,
  onCameraError,
  onCapture,
  onUseCaptured,
  onRetake,
}: ProfilePictureCameraTabProps) {
  return (
    <TabsContent value="camera" className="mt-0">
      <div className="p-4 flex flex-col items-center bg-muted/20">
        {cameraError ? (
          <div className="w-full aspect-square max-w-[320px] rounded-lg bg-muted flex items-center justify-center text-center p-4">
            <p className="text-sm text-muted-foreground">
              {cameraError}
            </p>
          </div>
        ) : capturedImage ? (
          <div className="relative">
            <img
              src={capturedImage}
              alt="Captured"
              className="w-40 h-40 rounded-full object-cover object-center border-4 border-background shadow-lg"
            />
          </div>
        ) : (
          <div className="relative rounded-lg overflow-hidden">
            <Webcam
              ref={webcamRef}
              audio={false}
              screenshotFormat="image/jpeg"
              screenshotQuality={0.9}
              videoConstraints={{
                width: 640,
                height: 640,
                facingMode: "user",
              }}
              onUserMediaError={onCameraError}
              className="w-full max-w-[320px] rounded-lg"
              mirrored
            />
            {/* Circular overlay guide */}
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="w-48 h-48 rounded-full border-4 border-white/50 border-dashed" />
            </div>
          </div>
        )}
      </div>

      {/* Camera Action Buttons */}
      <div className="p-4 flex flex-col gap-3 border-t">
        {capturedImage ? (
          <>
            <Button
              className="w-full"
              onClick={onUseCaptured}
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
                  Use This Photo
                </>
              )}
            </Button>
            <Button
              variant="outline"
              className="w-full"
              onClick={onRetake}
              disabled={isUploading}
            >
              <Camera className="w-4 h-4 mr-2" />
              Retake
            </Button>
          </>
        ) : (
          <Button
            className="w-full"
            onClick={onCapture}
            disabled={!!cameraError}
          >
            <Camera className="w-4 h-4 mr-2" />
            Take Photo
          </Button>
        )}
      </div>
    </TabsContent>
  );
}
