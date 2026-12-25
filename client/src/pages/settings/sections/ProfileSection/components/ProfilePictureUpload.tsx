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
import { Camera, Upload, Video } from "lucide-react";
import { ConfirmActionDialog } from "@/components/ConfirmActionDialog";
import { PhotoDialog } from "./PhotoDialog";
import { useToast } from "@/hooks/use-toast";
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
  const { toast } = useToast();
  const uploadPicture = useUploadProfilePicture();
  const deletePicture = useDeleteProfilePicture();

  const [showPictureModal, setShowPictureModal] = useState(false);
  const [isRemoveConfirmOpen, setIsRemoveConfirmOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<string>("upload");
  const [hasCamera, setHasCamera] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [capturedImage, setCapturedImage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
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
        toast({
          title: "File too large",
          description: "Profile picture must be less than 5MB",
          variant: "destructive",
        });
        e.target.value = "";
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

          {/* Camera button overlay: the keyboard's way in; its click reaches the picture's own handler. */}
          <button ref={openerRef} type="button" aria-label="Edit profile picture" className="max-md:h-11 max-md:w-11 absolute bottom-4 right-4 w-10 h-10 rounded-full bg-primary border-4 border-background flex items-center justify-center text-primary-foreground group-hover:bg-primary/90 transition-colors shadow-lg">
            <Camera className="w-5 h-5" />
          </button>
        </div>
      </div>

      <PhotoDialog
        open={showPictureModal}
        onClose={closeModal}
        title="Profile Picture"
        description="Upload a photo, take one with your camera, or remove the current one."
        openerRef={openerRef}
      >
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
        {/* Inside the window, so a click in the question does not count as outside it. */}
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
      </PhotoDialog>
    </div>
  );
}
