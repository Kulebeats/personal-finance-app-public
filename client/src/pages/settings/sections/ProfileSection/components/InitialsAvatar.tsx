import { getInitials, getInitialsGradient } from "./profile-initials";

interface InitialsAvatarProps {
  name: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}

export function InitialsAvatar({
  name,
  size = "md",
  className = "",
}: InitialsAvatarProps) {
  const sizeClasses = {
    sm: "w-[200px] h-[200px] text-7xl",
    md: "w-40 h-40 text-5xl",
    lg: "w-40 h-40 text-5xl",
  };

  const gradient = getInitialsGradient(name || "User");
  const initials = getInitials(name || "User");

  return (
    <div
      className={`${sizeClasses[size]} rounded-full bg-linear-to-br ${gradient} flex items-center justify-center text-white font-semibold shadow-lg ${className}`}
    >
      {initials}
    </div>
  );
}
