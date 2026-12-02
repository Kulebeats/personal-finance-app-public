/**
 * Occupation options for the profile OccupationSelect, grouped by category.
 * Extracted verbatim from OccupationSelect.tsx (client LOC limit).
 */

// Comprehensive occupation categories based on US Census/IRS classifications
// with additions relevant to Zambian context
export const occupationCategories = [
  {
    category: "Healthcare",
    occupations: [
      { value: "doctor", label: "Doctor / Physician" },
      { value: "nurse", label: "Nurse" },
      { value: "pharmacist", label: "Pharmacist" },
      { value: "dentist", label: "Dentist" },
      { value: "therapist", label: "Therapist" },
      { value: "veterinarian", label: "Veterinarian" },
      { value: "clinical_officer", label: "Clinical Officer" },
      { value: "lab_technician", label: "Lab Technician" },
      { value: "midwife", label: "Midwife" },
      { value: "healthcare_other", label: "Other Healthcare" },
    ],
  },
  {
    category: "Business & Finance",
    occupations: [
      { value: "accountant", label: "Accountant / Auditor" },
      { value: "banker", label: "Banker" },
      { value: "business_owner", label: "Business Owner" },
      { value: "financial_analyst", label: "Financial Analyst" },
      { value: "insurance_agent", label: "Insurance Agent" },
      { value: "manager", label: "Manager" },
      { value: "marketing_professional", label: "Marketing Professional" },
      { value: "sales_representative", label: "Sales Representative" },
      { value: "economist", label: "Economist" },
      { value: "hr_professional", label: "HR Professional" },
      { value: "business_other", label: "Other Business/Finance" },
    ],
  },
  {
    category: "Government & Public Sector",
    occupations: [
      { value: "civil_servant", label: "Civil Servant" },
      {
        value: "monitoring_evaluation_officer",
        label: "Monitoring & Evaluation Officer",
      },
      { value: "policy_analyst", label: "Policy Analyst" },
      { value: "diplomat", label: "Diplomat" },
      { value: "military", label: "Military / Defence" },
      { value: "police_officer", label: "Police Officer" },
      { value: "customs_officer", label: "Customs Officer" },
      { value: "government_other", label: "Other Government" },
    ],
  },
  {
    category: "Education & Research",
    occupations: [
      { value: "teacher", label: "Teacher" },
      { value: "lecturer", label: "Lecturer / Professor" },
      { value: "researcher", label: "Researcher" },
      { value: "librarian", label: "Librarian" },
      { value: "school_administrator", label: "School Administrator" },
      { value: "tutor", label: "Tutor" },
      { value: "education_other", label: "Other Education" },
    ],
  },
  {
    category: "Technology & Engineering",
    occupations: [
      { value: "software_developer", label: "Software Developer" },
      { value: "engineer", label: "Engineer" },
      { value: "it_specialist", label: "IT Specialist" },
      { value: "data_analyst", label: "Data Analyst" },
      { value: "network_administrator", label: "Network Administrator" },
      { value: "architect", label: "Architect" },
      { value: "surveyor", label: "Surveyor" },
      { value: "tech_other", label: "Other Tech/Engineering" },
    ],
  },
  {
    category: "Legal & Consulting",
    occupations: [
      { value: "lawyer", label: "Lawyer / Advocate" },
      { value: "paralegal", label: "Paralegal" },
      { value: "judge", label: "Judge / Magistrate" },
      { value: "consultant", label: "Consultant" },
      { value: "legal_other", label: "Other Legal" },
    ],
  },
  {
    category: "Agriculture & Mining",
    occupations: [
      { value: "farmer", label: "Farmer" },
      { value: "agricultural_officer", label: "Agricultural Officer" },
      { value: "miner", label: "Miner" },
      { value: "mining_engineer", label: "Mining Engineer" },
      { value: "fisherman", label: "Fisherman" },
      { value: "forestry_officer", label: "Forestry Officer" },
      { value: "agriculture_other", label: "Other Agriculture/Mining" },
    ],
  },
  {
    category: "Trades & Services",
    occupations: [
      { value: "electrician", label: "Electrician" },
      { value: "plumber", label: "Plumber" },
      { value: "mechanic", label: "Mechanic" },
      { value: "carpenter", label: "Carpenter" },
      { value: "welder", label: "Welder" },
      { value: "technician", label: "Technician" },
      { value: "driver", label: "Driver" },
      { value: "chef", label: "Chef / Cook" },
      { value: "hairdresser", label: "Hairdresser / Barber" },
      { value: "tailor", label: "Tailor" },
      { value: "trades_other", label: "Other Trades/Services" },
    ],
  },
  {
    category: "Media & Creative",
    occupations: [
      { value: "journalist", label: "Journalist" },
      { value: "graphic_designer", label: "Graphic Designer" },
      { value: "photographer", label: "Photographer" },
      { value: "musician", label: "Musician / Artist" },
      { value: "broadcaster", label: "Broadcaster" },
      { value: "content_creator", label: "Content Creator" },
      { value: "media_other", label: "Other Media/Creative" },
    ],
  },
  {
    category: "NGO & Development",
    occupations: [
      { value: "ngo_worker", label: "NGO Worker" },
      { value: "project_manager", label: "Project Manager" },
      { value: "social_worker", label: "Social Worker" },
      {
        value: "community_development",
        label: "Community Development Officer",
      },
      { value: "humanitarian_worker", label: "Humanitarian Worker" },
      { value: "ngo_other", label: "Other NGO/Development" },
    ],
  },
  {
    category: "Other",
    occupations: [
      { value: "student", label: "Student" },
      { value: "retired", label: "Retired" },
      { value: "homemaker", label: "Homemaker" },
      { value: "entrepreneur", label: "Entrepreneur" },
      { value: "freelancer", label: "Freelancer" },
      { value: "unemployed", label: "Currently Unemployed" },
      { value: "other", label: "Other" },
    ],
  },
];

// Flatten for search
export const allOccupations = occupationCategories.flatMap((cat) => cat.occupations);
