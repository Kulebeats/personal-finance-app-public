import React, { useState, useRef, useCallback, useEffect } from "react";
import Webcam from "react-webcam";
import { StaleOperationError } from "@/lib/operation-lifetime";
import { prepareCameraFile } from "./camera-file";
import { ProtectedImage } from "@/components/session/ProtectedImage";
import { isProtectedMediaSource } from "@/lib/protected-media";
import { useHouseholdAssetsAllowed } from "@/contexts/SessionContext";
import { InitialsAvatar } from "./InitialsAvatar";
import { ProfilePictureUploadTab } from "./ProfilePictureUploadTab";
import { ProfilePictureCameraTab } from "./ProfilePictureCameraTab";
import { Camera, X, Upload, Video } from "lucide-react";
import { ConfirmActionDialog } from "@/components/ConfirmActionDialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useFormContext } from "react-hook-form";
import {
  useProfile,
  useUploadProfilePicture,
  useDeleteProfilePicture,
} from "@/hooks/use-settings";

export function ProfilePictureUpload() {
  const householdAssetsAllowed = useHouseholdAssetsAllowed();
  const { setValue, watch } = useFormContext();
  const { data: profile } = useProfile();
  const uploadPicture = useUploadProfilePicture();
  const deletePicture = useDeleteProfilePicture();

  const [showPictureModal, setShowPictureModal] = useState(false);
  const [isRemoveConfirmOpen, setIsRemoveConfirmOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<string>("upload");
  const [hasCamera, setHasCamera] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [capturedImage, setCapturedImage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const webcamRef = useRef<Webcam>(null);

  const formValue = watch("profilePicture");
  const profilePictureUrl = formValue || profile?.profilePictureUrl;
  const userName = profile?.fullName || profile?.displayName || "";

  useEffect(() => {
    if (!householdAssetsAllowed) return;
    async function checkCamera() {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoDevices = devices.filter(
          (device) => device.kind === "videoinput"
        );
        setHasCamera(videoDevices.length > 0);
      } catch {
        setHasCamera(false);
      }
    }
    checkCamera();
  }, [householdAssetsAllowed]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 5 * 1024 * 1024) {
        alert("File size must be less than 5MB");
        return;
      }
      uploadPicture.mutate(file, {
        onSuccess: (data) => {
          setValue("profilePicture", data.pictureUrl, { shouldDirty: true });
          setShowPictureModal(false);
        },
      });
    }
    e.target.value = "";
  };

  const capturePhoto = useCallback(() => {
    if (webcamRef.current) {
      const imageSrc = webcamRef.current.getScreenshot();
      if (imageSrc) {
        setCapturedImage(imageSrc);
      }
    }
  }, []);

  const uploadCapturedPhoto = useCallback(async () => {
    if (!capturedImage) return;
    try {
      const file = await prepareCameraFile(capturedImage);
      uploadPicture.mutate(file, {
        onSuccess: (data) => {
          setValue("profilePicture", data.pictureUrl, { shouldDirty: true });
          setCapturedImage(null);
          setShowPictureModal(false);
        },
      });
    } catch (error) {
      if (!(error instanceof StaleOperationError)) setCameraError(error instanceof Error ? error.message : "Unable to prepare photo");
    }
  }, [capturedImage, uploadPicture, setValue]);

  const retakePhoto = () => {
    setCapturedImage(null);
  };

  const handleCameraError = useCallback(() => {
    setCameraError(
      "Unable to access camera. Please check your browser permissions."
    );
  }, []);

  const closeModal = () => {
    setShowPictureModal(false);
    setCapturedImage(null);
    setCameraError(null);
  };

  if (!householdAssetsAllowed) {
    return (
      <div className="space-y-3">
        {profilePictureUrl && !isProtectedMediaSource(profilePictureUrl)
          ? <ProtectedImage src={profilePictureUrl} alt="Profile" className="w-[200px] h-[200px] rounded-full object-cover" />
          : <InitialsAvatar name={userName || "User"} size="sm" />}
        <p className="text-sm text-muted-foreground">Create a household to manage uploaded profile images.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <input
        type="file"
        ref={fileInputRef}
        accept="image/jpeg,image/png,image/gif,image/webp"
        className="hidden"
        onChange={handleFileChange}
      />

      <div className="flex flex-col md:flex-row items-center md:items-end gap-6">
        {/* Avatar with camera button overlay - 200px */}
        <div
          className="relative cursor-pointer group shrink-0"
          onClick={() => setShowPictureModal(true)}
        >
          {/* Main avatar circle */}
          {profilePictureUrl ? (
            <ProtectedImage
              src={profilePictureUrl}
              alt="Profile"
              className="w-[200px] h-[200px] rounded-full object-cover object-center bg-muted border-[6px] border-background shadow-xl transition-transform group-hover:scale-[1.02]"
            />
          ) : (
            <InitialsAvatar
              name={userName}
              size="sm"
              className="border-[6px] border-background shadow-xl"
            />
          )}

          {/* Camera button overlay */}
          <div className="absolute bottom-4 right-4 w-10 h-10 rounded-full bg-primary border-4 border-background flex items-center justify-center text-primary-foreground group-hover:bg-primary/90 transition-colors shadow-lg">
            <Camera className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* Profile Picture Modal */}
      {showPictureModal && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 animate-in fade-in duration-200"
          onClick={closeModal}
        >
          <div
            className="bg-card rounded-xl shadow-xl max-w-md w-full mx-4 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="p-4 text-center border-b relative">
              <h3 className="font-semibold">Profile Picture</h3>
              <button
                type="button"
                onClick={closeModal}
                aria-label="Close"
                className="absolute top-4 right-4 text-muted-foreground hover:text-foreground"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Tabs for Upload / Camera */}
            <Tabs
              value={activeTab}
              onValueChange={setActiveTab}
              className="w-full"
            >
              <TabsList
                className="grid w-full grid-cols-2 mx-4 mt-4"
                style={{ width: "calc(100% - 2rem)" }}
              >
                <TabsTrigger value="upload" className="flex items-center gap-2">
                  <Upload className="w-4 h-4" />
                  Upload
                </TabsTrigger>
                {hasCamera && (
                  <TabsTrigger
                    value="camera"
                    className="flex items-center gap-2"
                  >
                    <Video className="w-4 h-4" />
                    Camera
                  </TabsTrigger>
                )}
                {!hasCamera && (
                  <TabsTrigger
                    value="camera"
                    disabled
                    className="flex items-center gap-2 opacity-50"
                  >
                    <Video className="w-4 h-4" />
                    No Camera
                  </TabsTrigger>
                )}
              </TabsList>

              <ProfilePictureUploadTab
                profilePictureUrl={profilePictureUrl}
                userName={userName}
                isUploading={uploadPicture.isPending}
                isDeleting={deletePicture.isPending}
                onChooseFile={() => fileInputRef.current?.click()}
                onRemove={() => setIsRemoveConfirmOpen(true)}
              />

              <ProfilePictureCameraTab
                webcamRef={webcamRef}
                cameraError={cameraError}
                capturedImage={capturedImage}
                isUploading={uploadPicture.isPending}
                onCameraError={handleCameraError}
                onCapture={capturePhoto}
                onUseCaptured={uploadCapturedPhoto}
                onRetake={retakePhoto}
              />
            </Tabs>
            {/* Inside the card, whose stopPropagation keeps dialog clicks from closing the modal. */}
            <ConfirmActionDialog
              open={isRemoveConfirmOpen}
              onOpenChange={setIsRemoveConfirmOpen}
              title="Remove profile picture?"
              description="Your initials are shown instead. You can upload a new photo at any time."
              confirmLabel="Remove photo"
              onConfirm={() =>
                deletePicture.mutate(undefined, {
                  onSuccess: () => {
                    setValue("profilePicture", null, { shouldDirty: true });
                    setShowPictureModal(false);
                  },
                })
              }
            />
          </div>
        </div>
      )}
    </div>
  );
}
