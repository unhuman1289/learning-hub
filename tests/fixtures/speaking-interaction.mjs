import { issueSpeakingScenario, practiceTopic } from '../../lib/speaking/contracts.ts';

const opening=[
  'Guten Tag! Hier ist das Stadtteilzentrum. Geht es um den Töpferkurs?',
  'Ich möchte meinen Termin für den Töpferkurs verschieben.',
  'Ich kann Donnerstag um halb elf anbieten.',
];
const confirmation='Donnerstag um halb elf passt mir.';
const acknowledgment='Einverstanden.';

export const speakingInteractionItem={
  objectiveId:'de-a2-reschedule-and-clarify',
  familyId:'reschedule-community-appointment',
  variantId:'pottery-course-appointment-01',
  rubricVersion:2,
  interactionVersion:1,
  scenario:issueSpeakingScenario(practiceTopic('de-DE','community'),'true'),
  answer:'thu-5-1030',
  anchors:{
    relevant:{
      lines:[...opening,confirmation,acknowledgment],
      expected:{taskRelevance:'relevant',heardReply:'replied',clarification:'unobserved'},
      level:'independent',
    },
    offTopic:{
      lines:[...opening,'Die Ausstellung war hervorragend, weil die Bilder so lebendig waren.',acknowledgment],
      expected:{taskRelevance:'not-demonstrated',heardReply:'replied',clarification:'unobserved'},
      level:'insufficient',
    },
    clarification:{
      lines:[...opening,'Heißt halb elf zehn Uhr dreißig?',opening[2],confirmation,acknowledgment],
      expected:{taskRelevance:'relevant',heardReply:'replied',clarification:'resolved'},
      level:'insufficient',
    },
  },
};
