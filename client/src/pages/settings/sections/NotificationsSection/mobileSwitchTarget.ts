// Below md, keep the 36 x 20 track centered inside the 44 x 44 switch button.
export const mobileSwitchTarget = [
  "max-md:relative max-md:h-11 max-md:w-11 max-md:justify-center max-md:shadow-none",
  "max-md:data-[state=checked]:bg-transparent max-md:data-[state=unchecked]:bg-transparent",
  "max-md:before:pointer-events-none max-md:before:absolute max-md:before:inset-0 max-md:before:m-auto",
  "max-md:before:h-5 max-md:before:w-9 max-md:before:rounded-full max-md:before:shadow-sm max-md:before:transition-colors",
  "max-md:data-[state=checked]:before:bg-primary max-md:data-[state=unchecked]:before:bg-input",
  "max-md:[&>span]:relative max-md:[&>span[data-state=checked]]:translate-x-2 max-md:[&>span[data-state=unchecked]]:-translate-x-2",
].join(" ");
